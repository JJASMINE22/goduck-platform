/*
 * Goduck 平台鸿蒙端 —— ArkWeb 壳（加载 nginx 同源入口）。
 * 设计要点：
 *   - 服务地址：仓库零明文（开源纪律，对齐 .env 凭据约定）。首次启动引导输入，
 *     仅持久化到设备本机 preferences；错误卡片可随时"更改服务地址"；
 *   - nginx 边缘 basic auth（全站含 /api / SSE / WS）：ArkWeb 不跨请求缓存凭据，
 *     壳层自管凭据缓存——每个 401 挑战在回调内同步静默重放，冷启动免输入；
 *     连续静默失败（凭据失效）自动清缓存转对话框重新录入；并行挑战聚合一次弹窗；
 *   - 前端 + /api 同一 origin：SSE 流式 / WS 语音 / cookie 会话走 ArkWeb 原生
 *     浏览器行为，壳层零干预，不触碰前端主题与功能逻辑；
 *   - App 模式标记注入（window.__GODUCK_APP__）+ 主题跟随系统（darkMode=Auto）；
 *   - 附件上传：onShowFileSelector → 系统文档选择器；
 *   - 弱网：主帧加载失败 → 错误卡片一键重试（SSE 断线由前端 Last-Event-ID 自恢复）；
 *   - 返回键：有历史则回退，否则双击退出。
 */
import web_webview from '@ohos.web.webview';
import { picker } from '@kit.CoreFileKit';
import { preferences } from '@kit.ArkData';
import { hilog } from '@kit.PerformanceAnalysisKit';
import { common } from '@kit.AbilityKit';
import { Constants } from '../common/Constants';

const LOG_DOMAIN: number = 0x0000;
const LOG_TAG: string = 'GoduckEntry';

/* nginx basic auth 凭据对话框（customStyle 自绘卡片，视觉与壳层统一） */
@CustomDialog
struct BasicAuthDialog {
  controller?: CustomDialogController;
  onConfirm: (user: string, password: string) => void = () => {};
  onCancel: () => void = () => {};
  @State user: string = '';
  @State password: string = '';

  build() {
    Column({ space: 16 }) {
      Text('站点需要登录')
        .fontSize(18)
        .fontWeight(FontWeight.Bold)
        .fontColor($r('app.color.text_primary'))
      Text('网关开启了基础认证（Basic Auth），请输入访问凭据')
        .fontSize(12)
        .fontColor($r('app.color.text_secondary'))
        .textAlign(TextAlign.Center)
      TextInput({ placeholder: '用户名' })
        .height(44)
        .fontSize(15)
        .fontColor($r('app.color.text_primary'))
        .placeholderColor($r('app.color.text_secondary'))
        .caretColor($r('app.color.brand'))
        .backgroundColor($r('app.color.fill_input'))
        .borderRadius(12)
        .border({ width: 1, color: $r('app.color.border') })
        .onChange((v: string) => {
          this.user = v;
        })
      TextInput({ placeholder: '密码' })
        .height(44)
        .fontSize(15)
        .fontColor($r('app.color.text_primary'))
        .placeholderColor($r('app.color.text_secondary'))
        .caretColor($r('app.color.brand'))
        .type(InputType.Password)
        .backgroundColor($r('app.color.fill_input'))
        .borderRadius(12)
        .border({ width: 1, color: $r('app.color.border') })
        .onChange((v: string) => {
          this.password = v;
        })
      Row({ space: 12 }) {
        Button('取消', { type: ButtonType.Capsule })
          .layoutWeight(1)
          .height(42)
          .fontSize(15)
          .fontWeight(FontWeight.Medium)
          .backgroundColor($r('app.color.fill_button'))
          .fontColor($r('app.color.text_primary'))
          .onClick(() => {
            this.controller?.close();
            this.onCancel();
          })
        Button('登录', { type: ButtonType.Capsule })
          .layoutWeight(1)
          .height(42)
          .fontSize(15)
          .fontWeight(FontWeight.Medium)
          .backgroundColor($r('app.color.brand'))
          .fontColor(Color.White)
          .onClick(() => {
            this.controller?.close();
            this.onConfirm(this.user, this.password);
          })
      }
      .width('100%')
      .margin({ top: 4 })
    }
    .alignItems(HorizontalAlign.Center)
    .width('100%')
    .padding({ top: 24, bottom: 24, left: 24, right: 24 })
    .backgroundColor($r('app.color.surface'))
    .borderRadius(20)
    .shadow({ radius: 28, color: $r('app.color.shadow'), offsetY: 10 })
  }
}

@Entry
@Component
struct Index {
  controller: web_webview.WebviewController = new web_webview.WebviewController();
  @State configured: boolean = false;
  @State inputUrl: string = '';
  @State loadProgress: number = 0;
  @State showLoading: boolean = false;
  @State netError: boolean = false;
  /* 非 @State：导航一律走 controller.loadUrl，避免状态变化触发 Web 组件重建 */
  serverUrl: string = '';
  /* basic auth 凭据缓存（内存 + 本机 preferences；ArkWeb 不跨请求缓存，须壳层代答） */
  private authUser: string = '';
  private authPwd: string = '';
  private authFailStreak: number = 0;
  private authDialogOpen: boolean = false;
  private pendingAuthConfirms: Array<(user: string, pwd: string) => void> = [];
  private pendingAuthCancels: Array<() => void> = [];
  private lastBackAt: number = 0;
  /* preferences 实例缓存：一次创建进程内复用（ArkData 同名实例幂等，缓存省去
     重复解析；修复期顺带全链路 hilog，敏感值只记长度/布尔，不落日志） */
  private prefs: preferences.Preferences | null = null;

  authDialog: CustomDialogController = new CustomDialogController({
    builder: BasicAuthDialog({
      onConfirm: (user: string, password: string) => {
        this.authDialogOpen = false;
        const confirms = this.pendingAuthConfirms;
        const cancels = this.pendingAuthCancels;
        this.pendingAuthConfirms = [];
        this.pendingAuthCancels = [];
        if (user.trim().length === 0) {
          for (const fn of cancels) {
            fn();
          }
          return;
        }
        this.authUser = user.trim();
        this.authPwd = password;
        this.authFailStreak = 0;
        this.saveAuthCache();
        for (const fn of confirms) {
          fn(this.authUser, this.authPwd);
        }
      },
      onCancel: () => {
        this.authDialogOpen = false;
        const cancels = this.pendingAuthCancels;
        this.pendingAuthConfirms = [];
        this.pendingAuthCancels = [];
        for (const fn of cancels) {
          fn();
        }
      }
    }),
    autoCancel: false,
    customStyle: true
  });

  aboutToAppear(): void {
    const saved: string = this.loadSavedServerUrl();
    if (saved.length > 0) {
      this.serverUrl = saved;
      this.inputUrl = saved;
      this.configured = true;
    }
    this.loadAuthCache();
  }

  /* ---- 设备本机持久化（对齐项目 .env 凭据纪律：值只存在于设备本地）----
   * 上下文解析链：AppStorage 的 UIAbility context（EntryAbility.onCreate 注入，
   * 全生命周期稳定）→ 兜底页面宿主 context。原先仅依赖 getHostContext()，
   * 早期生命周期取不到时被空 catch 静默吞掉——保存从未落盘，重启即回
   * 首启面板（"断开调试/重启后应用不可用"的根因）。 */
  private getPrefs(): preferences.Preferences | null {
    if (this.prefs) {
      return this.prefs;
    }
    let ctx: common.UIAbilityContext | undefined = AppStorage.get<common.UIAbilityContext>('abilityContext');
    if (!ctx) {
      try {
        ctx = this.getUIContext().getHostContext() as common.UIAbilityContext;
      } catch (err) {
        hilog.error(LOG_DOMAIN, LOG_TAG, 'getHostContext failed: %{public}s', `${err}`);
      }
    }
    if (!ctx) {
      hilog.error(LOG_DOMAIN, LOG_TAG, 'getPrefs: no usable context, persistence disabled');
      return null;
    }
    try {
      this.prefs = preferences.getPreferencesSync(ctx, { name: Constants.PREFS_NAME });
      hilog.info(LOG_DOMAIN, LOG_TAG, 'prefs instance ready (%{public}s)', Constants.PREFS_NAME);
    } catch (err) {
      hilog.error(LOG_DOMAIN, LOG_TAG, 'getPreferencesSync failed: %{public}s', `${err}`);
    }
    return this.prefs;
  }

  private loadSavedServerUrl(): string {
    const prefs = this.getPrefs();
    if (!prefs) {
      return '';
    }
    try {
      const saved = prefs.getSync(Constants.KEY_SERVER_URL, '') as string;
      hilog.info(LOG_DOMAIN, LOG_TAG, 'load server_url: len=%{public}d', saved.length);
      return saved;
    } catch (err) {
      hilog.error(LOG_DOMAIN, LOG_TAG, 'load server_url failed: %{public}s', `${err}`);
    }
    return '';
  }

  private saveServerUrl(url: string): void {
    const prefs = this.getPrefs();
    if (!prefs) {
      hilog.error(LOG_DOMAIN, LOG_TAG, 'save server_url skipped: no prefs');
      return;
    }
    try {
      prefs.putSync(Constants.KEY_SERVER_URL, url);
      prefs
        .flush()
        .then(() => {
          hilog.info(LOG_DOMAIN, LOG_TAG, 'server_url flushed, len=%{public}d', url.length);
        })
        .catch((err: Object) => {
          hilog.error(LOG_DOMAIN, LOG_TAG, 'server_url flush failed: %{public}s', `${err}`);
        });
    } catch (err) {
      hilog.error(LOG_DOMAIN, LOG_TAG, 'server_url put failed: %{public}s', `${err}`);
    }
  }

  private loadAuthCache(): void {
    const prefs = this.getPrefs();
    if (!prefs) {
      return;
    }
    try {
      const user = prefs.getSync(Constants.KEY_AUTH_USER, '') as string;
      const pwd = prefs.getSync(Constants.KEY_AUTH_PWD, '') as string;
      hilog.info(LOG_DOMAIN, LOG_TAG, 'load auth cache: user=%{public}s', user.length > 0 ? 'present' : 'empty');
      if (user.length > 0 && pwd.length > 0) {
        this.authUser = user;
        this.authPwd = pwd;
      }
    } catch (err) {
      hilog.error(LOG_DOMAIN, LOG_TAG, 'load auth cache failed: %{public}s', `${err}`);
    }
  }

  private saveAuthCache(): void {
    const prefs = this.getPrefs();
    if (!prefs) {
      return;
    }
    try {
      prefs.putSync(Constants.KEY_AUTH_USER, this.authUser);
      prefs.putSync(Constants.KEY_AUTH_PWD, this.authPwd);
      prefs
        .flush()
        .then(() => {
          hilog.info(LOG_DOMAIN, LOG_TAG, 'auth cache flushed: user=%{public}s', this.authUser.length > 0 ? 'present' : 'empty');
        })
        .catch((err: Object) => {
          hilog.error(LOG_DOMAIN, LOG_TAG, 'auth cache flush failed: %{public}s', `${err}`);
        });
    } catch (err) {
      hilog.error(LOG_DOMAIN, LOG_TAG, 'auth cache put failed: %{public}s', `${err}`);
    }
  }

  private connectServer(): void {
    const url: string = this.inputUrl.trim();
    if (url.length === 0) {
      this.toast('请输入服务地址');
      return;
    }
    if (!url.startsWith('http://') && !url.startsWith('https://')) {
      this.toast('地址需以 http:// 或 https:// 开头');
      return;
    }
    /* 换了服务入口：边缘网关随之更换，旧 basic auth 凭据一并作废 */
    if (this.serverUrl.length > 0 && url !== this.serverUrl) {
      this.authUser = '';
      this.authPwd = '';
      this.authFailStreak = 0;
      this.saveAuthCache();
    }
    this.serverUrl = url;
    this.inputUrl = url;
    this.configured = true;
    this.netError = false;
    this.saveServerUrl(url);
    this.loadServerIntoWeb(0);
  }

  /* URL → Web 的唯一装载入口（带退避重试）：
     冷启动 onControllerAttached 阶段 controller 可能尚未完成底层初始化，
     loadUrl 抛 init error 被吞后恒停 about:blank——深色模式下即"整屏黑"，
     且无任何页面事件（加载卡/错误卡都不出现）。重试兜底 + 终态失败转
     netError 错误卡片（可见可重试），绝不再静默黑屏。 */
  private loadServerIntoWeb(attempt: number): void {
    try {
      this.controller.loadUrl(this.serverUrl);
      hilog.info(LOG_DOMAIN, LOG_TAG, 'loadUrl ok (attempt %{public}d)', attempt);
    } catch (err) {
      hilog.error(LOG_DOMAIN, LOG_TAG, 'loadUrl failed (attempt %{public}d): %{public}s', `${attempt}`, `${err}`);
      if (attempt < 4) {
        setTimeout(() => {
          this.loadServerIntoWeb(attempt + 1);
        }, 200 * (attempt + 1));
      } else {
        this.showLoading = false;
        this.netError = true;
      }
    }
  }

  private changeServer(): void {
    this.inputUrl = this.serverUrl;
    this.configured = false;
  }

  build() {
    Stack({ alignContent: Alignment.Center }) {
      /* 初次导航由 src 参数直接承载（aboutToAppear 已完成 prefs 读取，首帧
         build 时 configured/serverUrl 即就绪）：onControllerAttached 内调
         loadUrl 存在 controller 就绪竞态——调用不抛错也会被静默丢弃，
         WebView 恒停 about:blank（深色下即整屏黑、无任何页面事件），
         DevTools 实测复现。src 非 @State，后续状态变化不会重置本导航。 */
      Web({ src: this.configured && this.serverUrl.length > 0 ? this.serverUrl : 'about:blank', controller: this.controller })
        .width('100%')
        .height('100%')
        .javaScriptAccess(true)
        .domStorageAccess(true)
        .databaseAccess(true)
        .fileAccess(false)
        .onlineImageAccess(true)
        .geolocationAccess(false)
        .zoomAccess(true)
        .multiWindowAccess(false)
        .mixedMode(MixedMode.All)
        .cacheMode(CacheMode.Default)
        /* App 环境标记：document-start 注入（先于页面任何 JS 执行、全源匹配），
           前端 lib/appEnv.ts 读取后进入 App 模式（Qwen 式会话排版 /
           concise 缺省 / 管理面只读） */
        .javaScriptOnDocumentStart([
          { script: 'window.__GODUCK_APP__ = true;', scriptRules: ['*'] }
        ])
        /* prefers-color-scheme 透传系统深浅色：前端未显式选过主题时即跟随手机
           （解决系统深色下状态栏与页面上下端色差） */
        .darkMode(WebDarkMode.Auto)
        .onControllerAttached(() => {
          hilog.info(LOG_DOMAIN, LOG_TAG, 'controller attached, configured=%{public}s', `${this.configured}`);
          /* 兜底：600ms 后仍停 about:blank（src 初载被异常拦截等罕见情形）才补载 */
          if (this.configured && this.serverUrl.length > 0) {
            setTimeout(() => {
              try {
                if (this.controller.getUrl() === 'about:blank') {
                  hilog.warn(LOG_DOMAIN, LOG_TAG, 'still on about:blank, fallback loadUrl');
                  this.loadServerIntoWeb(0);
                }
              } catch (err) {
                hilog.error(LOG_DOMAIN, LOG_TAG, 'getUrl check failed: %{public}s', `${err}`);
              }
            }, 600);
          }
        })
        .onPageBegin(() => {
          this.authFailStreak = 0;
          this.netError = false;
          this.loadProgress = 0;
          this.showLoading = this.configured;
        })
        .onProgressChange((event) => {
          if (event) {
            this.loadProgress = event.newProgress;
            this.authFailStreak = 0;
          }
        })
        .onPageEnd(() => {
          this.showLoading = false;
          this.authFailStreak = 0;
        })
        .onErrorReceive((event) => {
          if (this.configured && event && event.request && event.request.isMainFrame()) {
            this.showLoading = false;
            this.netError = true;
          }
        })
        .onHttpAuthRequest((event) => {
          if (event && event.handler) {
            if (this.authUser.length > 0) {
              if (this.authFailStreak >= 6) {
                /* 静默重放连续被挑战：缓存凭据已失效，清缓存转对话框重新录入 */
                this.authUser = '';
                this.authPwd = '';
                this.authFailStreak = 0;
                this.saveAuthCache();
              } else {
                this.authFailStreak += 1;
                event.handler.confirm(this.authUser, this.authPwd);
                return true;
              }
            }
            /* 无可用凭据：聚合并行挑战，一次弹窗统一应答 */
            this.pendingAuthConfirms.push((user: string, pwd: string) => {
              event.handler.confirm(user, pwd);
            });
            this.pendingAuthCancels.push(() => {
              event.handler.cancel();
            });
            if (!this.authDialogOpen) {
              this.authDialogOpen = true;
              this.authDialog.open();
            }
          }
          return true;
        })
        .onShowFileSelector((event) => {
          /* <input type="file"> → 系统文档选择器；取消/失败必须回传空列表，防前端 Promise 挂起 */
          const docPicker = new picker.DocumentViewPicker();
          docPicker
            .select()
            .then((uris: Array<string>) => {
              event.result.handleFileList(uris);
            })
            .catch(() => {
              event.result.handleFileList([]);
            });
          return true;
        })

      if (this.showLoading && this.configured && !this.netError) {
        this.LoadingCard()
      }
      if (this.netError && this.configured) {
        this.ErrorCard()
      }
      if (!this.configured) {
        this.SetupPanel()
      }
    }
    .width('100%')
    .height('100%')
    .backgroundColor($r('app.color.page_background'))
  }

  /* 首启 / 重配置面板：服务地址输入（地址仅存设备本机，仓库零明文） */
  @Builder
  SetupPanel() {
    Column({ space: 14 }) {
      Image($r('app.media.startIcon'))
        .width(88)
        .height(88)
        .borderRadius(22)
        .shadow({ radius: 16, color: $r('app.color.shadow'), offsetY: 6 })
      Text('冲鸭')
        .fontSize(26)
        .fontWeight(FontWeight.Bold)
        .fontColor($r('app.color.text_primary'))
        .letterSpacing(1)
      Text('连接你的平台服务')
        .fontSize(14)
        .fontColor($r('app.color.text_secondary'))
      TextInput({ placeholder: 'https://your-domain.example', text: this.inputUrl })
        .height(46)
        .fontSize(15)
        .fontColor($r('app.color.text_primary'))
        .placeholderColor($r('app.color.text_secondary'))
        .placeholderFont({ size: 15 })
        .caretColor($r('app.color.brand'))
        .backgroundColor($r('app.color.fill_input'))
        .borderRadius(14)
        .border({ width: 1, color: $r('app.color.border') })
        .maxLength(200)
        .margin({ top: 12 })
        .onChange((v: string) => {
          this.inputUrl = v;
        })
      Button('连接', { type: ButtonType.Capsule })
        .width(180)
        .height(44)
        .fontSize(16)
        .fontWeight(FontWeight.Medium)
        .backgroundColor($r('app.color.brand'))
        .fontColor(Color.White)
        .margin({ top: 8 })
        .onClick(() => {
          this.connectServer();
        })
      Text('支持内网地址或 ddnsto 穿透域名（需覆盖前端与 /api 同源入口）\n地址仅保存在本机，不会进入开源仓库')
        .fontSize(11)
        .fontColor($r('app.color.text_hint'))
        .textAlign(TextAlign.Center)
        .lineHeight(17)
        .margin({ top: 18 })
    }
    .width('100%')
    .height('100%')
    .justifyContent(FlexAlign.Center)
    .backgroundColor($r('app.color.page_background'))
    .padding({ left: 36, right: 36 })
  }

  /* 加载中浮层：进度环 + 百分比，仅页面加载期间出现 */
  @Builder
  LoadingCard() {
    Column({ space: 10 }) {
      LoadingProgress()
        .width(42)
        .height(42)
        .color($r('app.color.brand'))
      Text(`${this.loadProgress}%`)
        .fontSize(12)
        .fontWeight(FontWeight.Medium)
        .fontColor($r('app.color.text_secondary'))
    }
    .justifyContent(FlexAlign.Center)
    .padding({ top: 26, bottom: 22, left: 44, right: 44 })
    .borderRadius(18)
    .backgroundColor($r('app.color.surface'))
    .shadow({ radius: 24, color: $r('app.color.shadow'), offsetY: 8 })
  }

  /* 主帧加载失败浮层：错误说明 + 重试 / 更换地址 */
  @Builder
  ErrorCard() {
    Column({ space: 8 }) {
      Text('无法连接服务器')
        .fontSize(17)
        .fontWeight(FontWeight.Bold)
        .fontColor($r('app.color.text_primary'))
      Text(`请检查网络后重试\n${this.serverUrl}`)
        .fontSize(13)
        .fontColor($r('app.color.text_secondary'))
        .textAlign(TextAlign.Center)
        .lineHeight(20)
      Button('重新加载', { type: ButtonType.Capsule })
        .width(144)
        .height(40)
        .fontSize(15)
        .fontWeight(FontWeight.Medium)
        .backgroundColor($r('app.color.brand'))
        .fontColor(Color.White)
        .margin({ top: 16 })
        .onClick(() => {
          this.netError = false;
          this.loadServerIntoWeb(0);
        })
      Text('更改服务地址')
        .fontSize(13)
        .fontColor($r('app.color.brand'))
        .margin({ top: 12 })
        .padding(6)
        .onClick(() => {
          this.changeServer();
        })
    }
    .justifyContent(FlexAlign.Center)
    .alignItems(HorizontalAlign.Center)
    .padding(28)
    .borderRadius(18)
    .backgroundColor($r('app.color.surface'))
    .shadow({ radius: 24, color: $r('app.color.shadow'), offsetY: 8 })
  }

  /* WebView 就绪前的提示统一走 UIContext 版 Toast（避免弃用 API） */
  private toast(message: string): void {
    this.getUIContext().getPromptAction().showToast({ message: message, duration: 1800, bottom: '40%' });
  }

  onBackPress(): boolean {
    if (this.configured) {
      try {
        if (this.controller.accessBackward()) {
          this.controller.backward();
          return true;
        }
      } catch (err) {
        /* WebView 未就绪：落入默认退出判定 */
      }
    }
    const now: number = Date.now();
    if (now - this.lastBackAt < Constants.DOUBLE_BACK_INTERVAL_MS) {
      return false;
    }
    this.lastBackAt = now;
    this.toast('再按一次返回键退出');
    return true;
  }
}
