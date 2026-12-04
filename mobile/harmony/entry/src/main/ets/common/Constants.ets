/* Goduck 鸿蒙壳全局常量 */
export class Constants {
  /* 凭据纪律（对齐项目 .env 约定）：仓库不落任何服务地址/密钥明文。
   * 服务地址由用户首次启动时在 App 内输入，仅持久化到设备本机 preferences。 */
  static readonly PREFS_NAME: string = 'goduck_app';
  static readonly KEY_SERVER_URL: string = 'server_url';
  /* nginx 边缘 basic auth 凭据（ArkWeb 不跨请求缓存，壳层代答并本机持久化） */
  static readonly KEY_AUTH_USER: string = 'auth_user';
  static readonly KEY_AUTH_PWD: string = 'auth_pwd';

  /* 双击返回退出的判定窗口（ms） */
  static readonly DOUBLE_BACK_INTERVAL_MS: number = 2000;
}
