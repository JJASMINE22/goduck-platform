"""L1 统一判定器（plan: jev-shell-guard-l1-v2）：shell 感知的确定性放行面。

judge_l1(command, ctx) → L1Verdict(source) | None：None = 不属 L1（回落 L2 问人）。
任何解析异常或不确定构造一律 None（fail-closed），绝不抛出——when() 内同步执行。

放行面四类（source）：rule_whitelist 只读 / rule_workspace 工作区写与脚本 /
rule_net curl GET / rule_mcp_allow 在册 MCP 前置依赖（复用 jev_gate.mcp_prereq_whitelisted）。

安全不变量（改规则前逐条对照单测）：
- 放行依据是「每条简单命令都在允许面内」，不是黑名单；不认识的构造一律不放行。
- 路径仅词法校验：相对路径（cwd 即 per-user 工作区）、本用户工作区绝对路径、/tmp/、
  只读目录（只读）；拒绝 `..` 段、`~`、其余一切绝对路径。符号链接不解析。
- `$`/反引号/子 shell/后台/heredoc/循环/非代理变量赋值一律不放行。
- 未加引号的通配符只允许出现在同一简单命令的 `--` 之后（防文件名展开成选项）。
- 解析差异只能让判定更严：凡 shlex 与 shell 理解可能不同的文本（未加引号的 `#`、`\r`、
  `&>` `&>>`、不认识的运算符）一律先拒，不放行。生产 shell 是 /bin/sh = dash（非 bash）。
- `env <程序>` 可执行任意命令：仅放行无参 env。
"""
from __future__ import annotations

import re
import shlex
from collections.abc import Callable
from dataclasses import dataclass

READ = frozenset(
    "ls dir cd cat head tail wc grep egrep fgrep rg date pwd echo printf which whereis file stat du df "
    "sort uniq cut tr diff md5sum sha256sum basename dirname true false test sleep tree type whoami "
    "hostname uname id groups printenv seq nl get-childitem get-location get-content get-item "
    "get-date get-command get-help get-variable".split()
)
WRITE = frozenset("mkdir touch cp mv rm tee rmdir".split())
PKG_PROGS = frozenset("pip pip3 uv uvx python python3".split())
PROXY = frozenset(
    "http_proxy https_proxy all_proxy no_proxy HTTP_PROXY HTTPS_PROXY ALL_PROXY NO_PROXY".split()
)
CTRL = frozenset(
    "for if while until do done then fi elif else case esac function select time exec exit return".split()
)
GIT_RO = frozenset("status log diff show rev-parse".split())
FIND_EFFECT = frozenset("-delete -exec -execdir -ok -okdir -fprint -fls -fprintf".split())
# 生产 shell 是 /bin/sh = dash：`&>` / `&>>` 在 dash 里是「后台 & + 重定向」而非 bash 的合并输出，
# 语义不同，一律拒绝（见 _OK_OPS）。这里只列 POSIX 重定向。
RD = (">", ">>", ">|", "<", ">&")
_OK_OPS = frozenset({";", "&&", "||", "|", ">", ">>", ">|", "<", ">&"})
OUT = (">", ">>", ">|", ">&")
DEV_NULLISH = frozenset({"/dev/null", "/dev/stdout", "/dev/stderr"})
CURL_VAL = {
    "-o": "path", "--output": "path", "-A": "str", "--user-agent": "str", "-H": "str", "--header": "str",
    "-w": "str", "--write-out": "str", "-e": "str", "--referer": "str", "-m": "num", "--max-time": "num",
    "--connect-timeout": "num", "--retry": "num", "--limit-rate": "rate",
}
CURL_SHORT = frozenset("sSLkfnvIj")
CURL_LONG = frozenset(
    "--silent --insecure --location --compressed --head --no-buffer --fail --globoff".split()
)
CURL_LONG_EQ = re.compile(r"--(?:max-time|connect-timeout|retry)=\d+(?:\.\d+)?|--limit-rate=\d+[KMG]?")
HOST_RE = re.compile(r"^(?=.{1,253}$)(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,63}$")
HOST_DENY_SUFFIX = (".local", ".internal", ".localhost", ".lan", ".home", ".corp")
ASSIGN = re.compile(r"^[A-Za-z_][A-Za-z0-9_]*=")
ABS = re.compile(r"(?:^|[=\s,]|^-[A-Za-z])(/[^\s]*)")
DOTS = re.compile(r"(?:^|[=\s,/])\.\.(?:/|$)")
# 引号内 / 反斜杠转义的 * ? [ 不是通配符：预处理时替换成此占位符，使 token 中的 * ? [ 恒为未加引号的通配符。
_GLOB_MARK = "\ue000"
_GLOB_CHARS = "*?["
RANK = {"READ": 0, "WRITE": 1, "PY": 1, "NET": 2, "MCP": 3}
BY_RANK = ("rule_whitelist", "rule_workspace", "rule_net", "rule_mcp_allow")


class Reject(Exception):
    """不属 L1 放行面（回落 L2）。"""


@dataclass(frozen=True)
class L1Context:
    workspace_root: str
    readonly_roots: tuple[str, ...] = ()
    allow_net: bool = True
    mcp_prereq: Callable[[str], bool] | None = None


@dataclass(frozen=True)
class L1Verdict:
    source: str


def _under(path: str, root: str) -> bool:
    return path == root or path.startswith(root.rstrip("/") + "/")


def _abs_ok(path: str, write: bool, ctx: L1Context) -> bool:
    if path == "/dev/null" or _under(path, ctx.workspace_root) or path.startswith("/tmp/"):
        return True
    if path in DEV_NULLISH:
        return not write  # /dev/stdout、/dev/stderr 仅作读侧目标
    return not write and any(_under(path, r) for r in ctx.readonly_roots)


def _lex(tokens: list[str], write: bool, ctx: L1Context, skip: int = -1) -> None:
    """词法路径策略：`..` 段 / 越界绝对路径即拒（skip = 跳过的下标，用于 sed 脚本）。"""
    for n, t in enumerate(tokens):
        if n == skip:
            continue
        if DOTS.search(t):
            raise Reject
        for m in ABS.finditer(t):
            if not _abs_ok(m.group(1), write, ctx):
                raise Reject


def _redirs_ok(redirs: list[tuple[str, str]], zone: str, ctx: L1Context) -> None:
    """重定向目标策略：输出仅工作区 / tmp / dev-nullish；相对目标仅工作区 zone。"""
    for o, tg in redirs:
        if "~" in tg or DOTS.search(tg):
            raise Reject
        if tg.startswith("/"):
            ok = tg in DEV_NULLISH or _abs_ok(tg, o != "<", ctx)
        else:
            ok = zone == "workspace" if o != "<" else True
        if not ok:
            raise Reject


def _nl_to_semi(s: str) -> str | None:
    """预处理：引号外换行 → ` ; `；反斜杠+换行为续行（丢弃）；引号内与转义的 `* ? [` → 占位符。

    引号不闭合、以反斜杠结尾、或含未加引号的 `#` → None。`#` 在词首是 shell 注释
    （其后的 `cd` 会变成无参 `cd` 而回到 HOME），词中又是普通字符；shlex 的注释规则
    与此不同，无法可靠还原，所以一律不放行（引号内的 `#` 不受影响）。
    """
    out: list[str] = []
    q: str | None = None
    it = iter(s)
    for ch in it:
        if ch == "\\" and q != "'":
            nxt = next(it, None)
            if nxt is None:
                return None
            if nxt == "\n":
                continue
            if nxt in _GLOB_CHARS:
                out.append(_GLOB_MARK)
                continue
            out.append("\\")
            out.append(nxt)
            continue
        if q is None:
            if ch == "#":
                return None
            if ch in ("'", '"'):
                q = ch
            elif ch == "\n":
                out.append(" ; ")
                continue
        else:
            if ch == q:
                q = None
            elif ch in _GLOB_CHARS:
                out.append(_GLOB_MARK)
                continue
        out.append(ch)
    return None if q is not None else "".join(out)


def _split(toks: list[str]) -> list[list[list[str]]]:
    """token 流 → 管道线列表（每条管道线 = 简单命令列表）。"""
    pipelines: list[list[list[str]]] = []
    cur: list[list[str]] = []
    sc: list[str] = []
    for t in toks:
        if t in (";", "&&", "||"):
            if sc:
                cur.append(sc)
                sc = []
            if cur:
                pipelines.append(cur)
                cur = []
        elif t == "|":
            if sc:
                cur.append(sc)
                sc = []
        else:
            sc.append(t)
    if sc:
        cur.append(sc)
    if cur:
        pipelines.append(cur)
    return pipelines


def _args_redirs(rest: list[str]) -> tuple[list[str], list[tuple[str, str]]]:
    args: list[str] = []
    redirs: list[tuple[str, str]] = []
    j = 0
    while j < len(rest):
        t = rest[j]
        if t.isdigit() and j + 1 < len(rest) and rest[j + 1] in (">", ">>", ">|", ">&", "<"):
            j += 1  # fd 前缀数字（2> / 1>>）
            continue
        if t in RD:
            tg = rest[j + 1] if j + 1 < len(rest) else ""
            op = t
            j += 2
            if op == ">&" and re.fullmatch(r"&?\d+", tg):
                continue  # fd 复制（2>&1）
            redirs.append((op, tg))
            continue
        args.append(t)
        j += 1
    return args, redirs


def _has_glob(token: str) -> bool:
    """token 是否含未加引号的通配符（引号内的已在预处理时替换为占位符）。"""
    return any(ch in token for ch in _GLOB_CHARS)


def _globs_ok(args: list[str], redirs: list[tuple[str, str]]) -> None:
    """未加引号的通配符会按文件名展开，可能把文件名变成选项（目录里有名为 -rf 的文件时
    `rm *` 等价于 `rm -rf …`）。因此通配符只允许出现在同一简单命令的 `--` 之后，且不得作重定向目标。"""
    if any(_has_glob(tg) for _, tg in redirs):
        raise Reject
    seen_dd = False
    for a in args:
        if a == "--":
            seen_dd = True
        elif _has_glob(a) and not seen_dd:
            raise Reject


def _sed_script_ok(s: str) -> bool:
    """仅单条 `s<分隔符>…<分隔符>…<分隔符>[gpniIM0-9]` 替换（无 e/w 执行与写文件）。"""
    if len(s) < 4 or s[0] != "s" or s[1].isalnum() or s[1] in ("\\", " "):
        return False
    parts = re.split(r"(?<!\\)" + re.escape(s[1]), s[2:])
    return len(parts) == 3 and re.fullmatch(r"[gpniIM0-9]*", parts[2]) is not None


def _classify(prog: str, args: list[str], rest: list[str]) -> tuple[str, int]:
    """READ / WRITE 分类；返回 (类别, sed 脚本在 rest 中的下标或 -1)。"""
    if prog == "find":
        if any(a in FIND_EFFECT for a in args):
            raise Reject
    elif prog == "git":
        if not args or args[0] not in GIT_RO:
            raise Reject
    elif prog == "env":
        if args:
            raise Reject  # `env <程序>` 可执行任意命令，仅放行无参 env
    elif prog == "sort":
        if any(a == "-o" or a.startswith("--output") for a in args):
            raise Reject
    elif prog == "sed":
        k = 0
        while k < len(rest) and rest[k].startswith("-"):
            ok = re.fullmatch(r"-[nErsu]+", rest[k]) or rest[k] in (
                "--quiet", "--silent", "--regexp-extended",
            )
            if not ok:
                raise Reject
            k += 1
        if k >= len(rest) or not _sed_script_ok(rest[k]):
            raise Reject
        return "READ", k
    elif prog in WRITE:
        if prog == "rm" and any(
            a == "--recursive" or re.fullmatch(r"-[a-zA-Z]*[rR][a-zA-Z]*", a) for a in args
        ):
            raise Reject
        return "WRITE", -1
    elif prog not in READ:
        raise Reject
    return "READ", -1


def _curl(args: list[str], zone: str, ctx: L1Context) -> None:
    """curl GET：参数白名单 + 公网域名 URL。"""
    if not ctx.allow_net:
        raise Reject
    urls: list[str] = []
    i = 0
    while i < len(args):
        a = args[i]
        if a in CURL_VAL:
            v = args[i + 1] if i + 1 < len(args) else ""
            kind = CURL_VAL[a]
            if kind == "path":
                if v.startswith("/"):
                    if not _abs_ok(v, True, ctx):
                        raise Reject
                elif zone != "workspace" or DOTS.search(v):
                    raise Reject
            elif kind == "num" and not re.fullmatch(r"\d+(?:\.\d+)?", v):
                raise Reject
            elif kind == "rate" and not re.fullmatch(r"\d+[KMG]?", v):
                raise Reject
            elif kind == "str" and not v:
                raise Reject
            _lex([v], False, ctx)
            i += 2
        elif a.startswith("--"):
            if not (a in CURL_LONG or CURL_LONG_EQ.fullmatch(a)):
                raise Reject
            i += 1
        elif len(a) > 1 and a.startswith("-"):
            if not all(ch in CURL_SHORT for ch in a[1:]):
                raise Reject
            i += 1
        else:
            urls.append(a)
            i += 1
    if not urls:
        raise Reject
    for u in urls:
        m = re.match(r"^https?://([^/?#\s]+)", u, re.IGNORECASE)
        if not m:
            raise Reject
        netloc = m.group(1)
        if "@" in netloc:
            raise Reject
        host = netloc.split(":")[0].lower().strip("[]")
        if not HOST_RE.match(host) or host.endswith(HOST_DENY_SUFFIX):
            raise Reject


def _simple(c: list[str], zone: str, ctx: L1Context) -> tuple[str, str]:
    """单条简单命令 → (类别, 新 zone)。zone ∈ {workspace, readonly}。"""
    i = 0
    while i < len(c) and ASSIGN.match(c[i]):
        if c[i].split("=", 1)[0] not in PROXY:
            raise Reject
        i += 1
    if i < len(c) and c[i] == "export":
        i += 1
        while i < len(c) and ASSIGN.match(c[i]):
            if c[i].split("=", 1)[0] not in PROXY:
                raise Reject
            i += 1
        if i < len(c):
            raise Reject
        return "NOP", zone
    if i >= len(c):
        return "NOP", zone
    if i > 0 and c[i] != "curl":
        raise Reject  # 赋值前缀仅允许 curl（代理设置）
    prog = c[i]
    for sep in ("/", "\\"):
        prog = prog.rsplit(sep, 1)[-1]
    prog = prog.lower()
    rest = c[i + 1 :]
    if prog in CTRL:
        raise Reject
    args, redirs = _args_redirs(rest)
    _globs_ok(args, redirs)
    if prog in PKG_PROGS and ctx.mcp_prereq is not None and ctx.mcp_prereq(" ".join([prog, *rest])):
        if redirs:
            raise Reject
        return "MCP", zone
    if prog == "cd":
        if len(args) != 1:
            raise Reject
        _lex(args, False, ctx)
        t = args[0]
        if t.startswith("/"):
            if _under(t, ctx.workspace_root):
                return "READ", "workspace"
            if any(_under(t, r) for r in ctx.readonly_roots):
                return "READ", "readonly"
            raise Reject
        return "READ", zone
    if prog == "curl":
        if any(o == "<" for o, _ in redirs):
            raise Reject
        _curl(args, zone, ctx)
        _redirs_ok(redirs, zone, ctx)
        return "NET", zone
    if prog in ("python", "python3"):
        k = 0
        while k < len(args) and args[k].startswith("-") and args[k] not in ("-", "-c", "-m"):
            k += 1
        if k >= len(args) or not args[k].endswith(".py"):
            raise Reject  # -c / -m / - / heredoc 内联一律不走 L1
        if redirs:
            raise Reject
        _lex(rest, False, ctx)
        if zone != "workspace" and not args[k].startswith("/"):
            raise Reject
        return "PY", zone
    kind, skip = _classify(prog, args, rest)
    write = kind == "WRITE" or any(o in OUT and tg not in DEV_NULLISH for o, tg in redirs)
    _lex(rest, write, ctx, skip)
    _redirs_ok(redirs, zone, ctx)
    if write and zone != "workspace" and any(not a.startswith("-") for a in args):
        raise Reject
    return ("WRITE" if write else "READ"), zone


def _judge(command: str, ctx: L1Context) -> L1Verdict:
    if not command.strip() or "<<" in command or "\r" in command:
        raise Reject  # \r：shlex 当空白、bash 当普通字符，直接拒以免解析差异
    text = _nl_to_semi(command)
    if text is None:
        raise Reject
    lex = shlex.shlex(text, posix=True, punctuation_chars=";&|<>")
    lex.whitespace_split = True
    # shlex 的 # 注释规则与 shell 不一致（词中的 # 也当注释并丢弃其后整行），必须禁用；
    # 未加引号的 # 已在预处理阶段整条拒绝，引号内的 # 是普通字符。
    lex.commenters = ""
    toks = list(lex)
    if not toks:
        raise Reject
    for t in toks:
        if "$" in t or "`" in t or "~" in t or any(ord(ch) < 32 for ch in t):
            raise Reject
        if t[:1] in ("(", ")", "{", "}"):
            raise Reject
        if t and all(ch in ";&|<>" for ch in t) and t not in _OK_OPS:
            raise Reject  # & 、|& 、<& 、<> 、;; 、>>> 等不认识的运算符
    zone = "workspace"
    rank = 0
    for cmds in _split(toks):
        kinds: list[str] = []
        for c in cmds:
            kind, zone = _simple(c, zone, ctx)
            if kind != "NOP":
                kinds.append(kind)
        if any(k in ("PY", "MCP") for k in kinds) and len(kinds) > 1:
            raise Reject  # 脚本 / 在册包安装不进管道
        if "NET" in kinds:
            n = kinds.index("NET")
            if n != 0 or any(k != "READ" for k in kinds[n + 1 :]):
                raise Reject  # curl 须居首，其后只能接只读命令
        rank = max(rank, max((RANK[k] for k in kinds), default=0))
    return L1Verdict(BY_RANK[rank])


def judge_l1(command: str, ctx: L1Context) -> L1Verdict | None:
    """L1 统一判定：返回放行来源；None = 不属 L1（回落 L2）。任何异常一律 None。"""
    try:
        return _judge(command, ctx)
    except Exception:
        return None
