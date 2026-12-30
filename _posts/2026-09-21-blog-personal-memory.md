---
layout: post
title: "零第三方依赖：给 Cursor 搭一个纯本地的 personal-memory 个人记忆库"
date: 2026-09-21 22:06 +0800
last_modified_at: 2026-09-21 22:06 +0800
tags: [AI工程化, Cursor, MCP]
toc: true
mermaid: true
---
每次在 Cursor（一款内置 AI 助手的代码编辑器）里新开对话，AI 都会忘记你之前交代过的事情：常用仓库放在哪个目录、偏好的命令参数、本机环境的特殊配置、上次花半小时才排查出来的坑。把这些信息存进一个只运行在本机的个人记忆库 `personal-memory`，新对话开始时 AI 会先查一次记忆，再动手干活，全程不联网、数据不出本机。

## 解决的问题与适用边界

这套方案只管个人维度的长期信息，不替代项目文档，也不存放敏感凭据。

| 适合放进个人记忆 | 不适合放进个人记忆 |
|---|---|
| 个人编码与回答偏好 | 密码、Token（访问令牌）、Cookie（会话凭据） |
| 本机目录路径、常用调试命令 | 临时一次性的任务上下文 |
| 自己踩过的本机环境坑与修法 | 多人协作需要共享的团队架构文档 |
| 反复翻阅的个人操作手册 | 还在猜测、尚未验证的排障结论 |

第一期刻意不做两件事：不自动抓取全部聊天记录，也不引入向量数据库。自动抽取通常依赖后台大模型持续跑任务，本地维护成本高；个人记忆一般在几十到几百条规模，靠 SQLite（单文件本地关系型数据库，无需额外部署服务）的全文检索就足够快，等条目超过上千条再考虑向量检索。

## 整体架构与各层职责

只写一个存取脚本，AI 并不知道什么时候该去查。要让 AI 在新会话里主动回忆，需要三层配合：本地存储、本地 MCP（Model Context Protocol，给 AI 编辑器接入外部工具的标准协议）服务、以及提醒层。

```mermaid
flowchart LR
    U["用户发起新对话"] --> H["Hook 与 Rule 注入提醒"]
    H --> A["Cursor Agent 决定调用工具"]
    A -->|"JSON-RPC over stdio"| M["本地 MCP server.py"]
    M --> DB[("index.sqlite 检索与反馈")]
    M --> JL["facts.jsonl 纯文本流水"]
    M --> MD["handbooks/*.md 个人手册"]
```

三层分工如下：

- **本地存储（`~/.personal-memory/`）**：真正保存数据，目录权限设为 `700`（只允许当前系统用户访问）。
- **本地 MCP 服务（`server.py`）**：Cursor 拉起的一个本机 Python 进程，对外暴露 6 个工具，负责查询、写入、手册读取与评价记录。
- **提醒层（Rule + Hook）**：Rule（规则文件，每次对话自动附带给 AI 的指令）和 Hook（钩子，编辑器在会话启动等节点自动执行的脚本）共同提醒 AI「动手前先查个人记忆」。

## MCP 服务内部结构

新手第一次接触 MCP 时，容易把它想成必须部署在服务器上的网络服务。这里采用的是 stdio（标准输入输出，客户端启动本地子进程后通过文本流通信）模式，不监听任何网络端口，也不需要鉴权 Token。

整个服务按职责拆成四层：

### 1. 接入层：`~/.cursor/mcp.json`

这个配置文件告诉 Cursor 服务叫什么名字、用什么命令启动它。它不存任何记忆内容，只负责把子进程拉起来。

### 2. 协议层：stdio 收发循环

Cursor 往进程的标准输入 `stdin` 写一行 NDJSON（Newline Delimited JSON，每行一条完整 JSON 对象的文本格式），遵循 JSON-RPC（用 JSON 描述请求与返回的过程调用协议）；服务处理完后，往标准输出 `stdout` 回一行 JSON。

启动后会依次处理三类请求：

1. `initialize`：双方握手，声明服务名与能力。
2. `tools/list`：把支持的工具清单和参数格式告诉 Cursor。
3. `tools/call`：真正执行某次召回、写入或评价。

调试日志只能输出到标准错误 `stderr`，绝对不能用 `print` 写到 `stdout`。一旦日志混进 `stdout`，Cursor 解析 JSON 就会失败，服务随即异常退出。

### 3. 工具层：6 个读写能力

| 工具名 | 作用 |
|---|---|
| `recall_personal_memory` | 按自然语言检索个人事实；命中手册时只返回标题目录 |
| `get_handbook` | 按手册名读取整篇 Markdown（轻量级纯文本排版格式）全文 |
| `remember_fact` | 写入一条已确认的个人事实 |
| `remember_preference` | 写入个人习惯、本机路径或常用命令 |
| `remember_troubleshooting` | 按「症状、环境、根因、修复、验证」记录个人排障经验 |
| `feedback_memory` | 对某次召回的条目打 `useful`、`irrelevant` 或 `wrong` |

这里有两个实用设计。第一，召回手册时只回标题目录，需要细节再调 `get_handbook` 取全文，避免几千字的长文档一次性挤占对话上下文。第二，写入入口内置了敏感字段正则检查，遇到疑似 `password`、`token`、`cookie`、`密码` 等键值对会直接拒绝写入。

### 4. 存储层：`~/.personal-memory/`

| 文件或表 | 作用 |
|---|---|
| `index.sqlite` 的 `facts` 表 | 存事实正文、类型、标签、仓库名及有用/无关计数 |
| `index.sqlite` 的 `facts_fts` 表 | 基于 FTS5（SQLite 内置全文检索模块）的索引表 |
| `index.sqlite` 的 `recalls` 表 | 记录每次召回的批次编号 `recall_id` 与条目映射 |
| `index.sqlite` 的 `feedback` 表 | 保存评价结果，被多次标为无关的条目在后续排序里靠后 |
| `facts.jsonl` | JSONL（每行一条 JSON 的纯文本格式）追加流水，首次写入后生成，方便人工查看与备份 |
| `handbooks/*.md` | 你自己整理的个人长文档手册，文件名或一级标题即手册名 |

## 前置条件与环境检查

下面步骤以 macOS 和 Linux 为例，只需要两样东西：已安装的 Cursor，以及带 FTS5 支持的 Python 3（无需 `pip install` 任何第三方包）。

打开终端运行一条检查命令：

```bash
which python3 && python3 -c 'import sqlite3; sqlite3.connect(":memory:").execute("CREATE VIRTUAL TABLE t USING fts5(x)"); print("fts5 ok")'
```

看到两行输出即满足条件，例如：

```text
/opt/homebrew/bin/python3
fts5 ok
```

记下第一行的**完整绝对路径**（下文中用 `/opt/homebrew/bin/python3` 举例），同时运行 `echo "$HOME"` 记下你的用户主目录路径（例如 `/Users/你的用户名`），后面写配置文件时会直接用到。

## 搭建步骤

### 第一步：创建目录与权限

在终端建立个人记忆根目录及子目录，并把权限收紧到仅当前用户可读写：

```bash
mkdir -p "$HOME/.personal-memory/mcp" \
         "$HOME/.personal-memory/hooks" \
         "$HOME/.personal-memory/handbooks"
chmod 700 "$HOME/.personal-memory" \
          "$HOME/.personal-memory/mcp" \
          "$HOME/.personal-memory/hooks" \
          "$HOME/.personal-memory/handbooks"
```

### 第二步：编写本地 MCP 服务脚本

将下面的完整代码保存为 `~/.personal-memory/mcp/server.py`。脚本仅使用 Python 标准库，开启了 WAL（Write-Ahead Logging，SQLite 预写日志模式，可减少并发读写冲突），同时结合 FTS5 和 `LIKE` 子串匹配来兼容中文查询。

```python
#!/usr/bin/env python3
"""Local personal-memory MCP server (stdio, NDJSON)."""

from __future__ import annotations

import json
import os
import re
import sqlite3
import sys
import time
import uuid
from pathlib import Path

HOME = Path(os.environ.get("PERSONAL_MEMORY_HOME", Path.home() / ".personal-memory"))
DB_PATH = HOME / "index.sqlite"
FACTS_PATH = HOME / "facts.jsonl"
HANDBOOK_DIR = HOME / "handbooks"
SERVER_NAME = "personal-memory"
SERVER_VERSION = "0.1.0"
PROTOCOL_VERSION = "2024-11-05"
MAX_K = 12
SECRET_RE = re.compile(
    r"(password|passwd|pwd|secret|token|api[_-]?key|authorization|cookie|密码|口令)\s*[:=]",
    re.I,
)

TOOLS = [
    {
        "name": "recall_personal_memory",
        "description": (
            "查个人记忆库：个人偏好、本机路径、常用命令、私人踩坑、个人手册。"
            "动手前、用户提到个人习惯或本机环境时调用。手册只回目录，细节用 get_handbook。"
        ),
        "inputSchema": {
            "type": "object",
            "properties": {
                "query": {"type": "string", "description": "自然语言问题"},
                "k": {"type": "integer", "description": "事实条数上限，默认 6"},
            },
            "required": ["query"],
        },
    },
    {
        "name": "get_handbook",
        "description": "按名字取一本个人手册全文。name 照抄 recall 返回的手册名。",
        "inputSchema": {
            "type": "object",
            "properties": {"name": {"type": "string"}},
            "required": ["name"],
        },
    },
    {
        "name": "remember_fact",
        "description": "写入一条已确认的个人事实。禁止写入密码、Token、Cookie。",
        "inputSchema": {
            "type": "object",
            "properties": {
                "text": {"type": "string"},
                "tags": {"type": "string"},
                "repo": {"type": "string"},
            },
            "required": ["text"],
        },
    },
    {
        "name": "remember_preference",
        "description": "写入一条个人偏好或本机约定，如编辑器、路径、常用命令。",
        "inputSchema": {
            "type": "object",
            "properties": {
                "preference": {"type": "string"},
                "scope": {"type": "string"},
                "tags": {"type": "string"},
            },
            "required": ["preference"],
        },
    },
    {
        "name": "remember_troubleshooting",
        "description": "写入一条已验证的个人排障经验。根因和修复都确认后再写。",
        "inputSchema": {
            "type": "object",
            "properties": {
                "symptom": {"type": "string"},
                "environment": {"type": "string"},
                "root_cause": {"type": "string"},
                "fix": {"type": "string"},
                "verification": {"type": "string"},
                "repo": {"type": "string"},
            },
            "required": ["symptom", "root_cause", "fix"],
        },
    },
    {
        "name": "feedback_memory",
        "description": "评价某次召回中的一条事实：useful / irrelevant / wrong。",
        "inputSchema": {
            "type": "object",
            "properties": {
                "id": {"type": "string"},
                "verdict": {"type": "string"},
                "recall_id": {"type": "string"},
                "evidence": {"type": "string"},
            },
            "required": ["id", "verdict", "recall_id"],
        },
    },
]


def log(msg: str) -> None:
    sys.stderr.write(f"[{SERVER_NAME}] {msg}\n")
    sys.stderr.flush()


def connect() -> sqlite3.Connection:
    HOME.mkdir(parents=True, exist_ok=True)
    HANDBOOK_DIR.mkdir(parents=True, exist_ok=True)
    conn = sqlite3.connect(DB_PATH)
    conn.row_factory = sqlite3.Row
    conn.execute("PRAGMA journal_mode=WAL")
    conn.execute("PRAGMA foreign_keys=ON")
    conn.executescript(
        """
        CREATE TABLE IF NOT EXISTS facts (
            id TEXT PRIMARY KEY,
            text TEXT NOT NULL,
            type TEXT NOT NULL,
            tags TEXT NOT NULL DEFAULT '',
            repo TEXT NOT NULL DEFAULT '',
            created_at REAL NOT NULL,
            useful INTEGER NOT NULL DEFAULT 0,
            irrelevant INTEGER NOT NULL DEFAULT 0
        );
        CREATE VIRTUAL TABLE IF NOT EXISTS facts_fts USING fts5(
            id UNINDEXED, text, tags, repo
        );
        CREATE TABLE IF NOT EXISTS recalls (
            recall_id TEXT NOT NULL,
            item_id TEXT NOT NULL,
            fact_id TEXT NOT NULL,
            query TEXT NOT NULL,
            created_at REAL NOT NULL,
            PRIMARY KEY (recall_id, item_id)
        );
        CREATE TABLE IF NOT EXISTS feedback (
            recall_id TEXT NOT NULL,
            item_id TEXT NOT NULL,
            verdict TEXT NOT NULL,
            evidence TEXT NOT NULL DEFAULT '',
            created_at REAL NOT NULL,
            PRIMARY KEY (recall_id, item_id)
        );
        """
    )
    conn.commit()
    return conn


def insert_fact(conn: sqlite3.Connection, text: str, typ: str, tags: str = "", repo: str = "") -> dict:
    text = (text or "").strip()
    if not text:
        raise ValueError("内容不能为空")
    if SECRET_RE.search(text):
        raise ValueError("疑似密钥或密码，已拒绝写入个人记忆")
    fact_id = "p" + uuid.uuid4().hex[:12]
    now = time.time()
    conn.execute(
        "INSERT INTO facts(id, text, type, tags, repo, created_at) VALUES (?,?,?,?,?,?)",
        (fact_id, text, typ, tags or "", repo or "", now),
    )
    conn.execute(
        "INSERT INTO facts_fts(id, text, tags, repo) VALUES (?,?,?,?)",
        (fact_id, text, tags or "", repo or ""),
    )
    conn.commit()
    row = {"id": fact_id, "text": text, "type": typ, "tags": tags or "", "repo": repo or "", "created_at": now}
    with FACTS_PATH.open("a", encoding="utf-8") as fh:
        fh.write(json.dumps(row, ensure_ascii=False) + "\n")
    os.chmod(FACTS_PATH, 0o600)
    return row


def handbook_files() -> list[Path]:
    return sorted(p for p in HANDBOOK_DIR.glob("*.md") if p.is_file()) if HANDBOOK_DIR.exists() else []


def handbook_title(path: Path) -> str:
    try:
        for line in path.read_text(encoding="utf-8").splitlines():
            if line.startswith("# "):
                return line[2:].strip() or path.stem
    except OSError:
        pass
    return path.stem


def handbook_outline(text: str) -> str:
    return "\n".join([ln.rstrip() for ln in text.splitlines() if ln.startswith("#")][:40])


def find_handbook(name: str) -> Path | None:
    name = (name or "").strip()
    if not name:
        return None
    files = handbook_files()
    for path in files:
        if handbook_title(path) == name or path.stem == name:
            return path
    lowered = name.lower()
    for path in files:
        if lowered in handbook_title(path).lower() or lowered in path.stem.lower():
            return path
    return None


def tokenize(query: str) -> list[str]:
    parts = re.findall(r"[\w\u4e00-\u9fff]+", query or "", flags=re.U)
    return [p for p in parts if len(p) >= 2][:16]


def search_facts(conn: sqlite3.Connection, query: str, k: int) -> list[sqlite3.Row]:
    tokens = tokenize(query)
    rows: list[sqlite3.Row] = []
    seen: set[str] = set()
    if tokens:
        match = " OR ".join('"' + t.replace('"', "") + '"' for t in tokens)
        try:
            fetched = conn.execute(
                """
                SELECT f.* FROM facts_fts
                JOIN facts f ON f.id = facts_fts.id
                WHERE facts_fts MATCH ?
                ORDER BY f.irrelevant ASC, f.useful DESC, f.created_at DESC
                LIMIT ?
                """,
                (match, k * 2),
            ).fetchall()
        except sqlite3.OperationalError:
            fetched = []
        for row in fetched:
            if row["id"] not in seen:
                rows.append(row)
                seen.add(row["id"])
    like_q = f"%{query.strip()}%"
    extra = conn.execute(
        """
        SELECT * FROM facts
        WHERE text LIKE ? OR tags LIKE ? OR repo LIKE ?
        ORDER BY irrelevant ASC, useful DESC, created_at DESC
        LIMIT ?
        """,
        (like_q, like_q, like_q, k * 2),
    ).fetchall()
    for token in tokens:
        extra += conn.execute(
            "SELECT * FROM facts WHERE text LIKE ? OR tags LIKE ? ORDER BY created_at DESC LIMIT ?",
            (f"%{token}%", f"%{token}%", k),
        ).fetchall()
    for row in extra:
        if row["id"] not in seen:
            rows.append(row)
            seen.add(row["id"])
    return rows[:k]


def search_handbooks(query: str) -> list[dict]:
    tokens = tokenize(query)
    hits = []
    for path in handbook_files():
        try:
            text = path.read_text(encoding="utf-8")
        except OSError:
            continue
        title = handbook_title(path)
        blob = (title + "\n" + text).lower()
        if query.strip() and query.strip().lower() in blob:
            score = 2
        elif tokens and any(t.lower() in blob for t in tokens):
            score = 1
        else:
            continue
        hits.append(
            {
                "name": title,
                "outline": handbook_outline(text),
                "chars": len(text),
                "hint": "这是目录，不是内容；用 get_handbook 按 name 取全文。",
                "score": score,
            }
        )
    hits.sort(key=lambda x: (-x["score"], x["name"]))
    for item in hits:
        item.pop("score", None)
    return hits[:4]


def tool_result(payload, is_error: bool = False) -> dict:
    text = payload if isinstance(payload, str) else json.dumps(payload, ensure_ascii=False)
    out = {"content": [{"type": "text", "text": text}]}
    if is_error:
        out["isError"] = True
    return out


def handle_tool(name: str, args: dict) -> dict:
    conn = connect()
    try:
        if name == "recall_personal_memory":
            query = str(args.get("query") or "").strip()
            if not query:
                return tool_result("query 不能为空", True)
            try:
                k = max(1, min(int(args.get("k", 6)), MAX_K))
            except (TypeError, ValueError):
                k = 6
            facts = search_facts(conn, query, k)
            handbooks = search_handbooks(query)
            recall_id = "r" + uuid.uuid4().hex
            now = time.time()
            memories = []
            for i, row in enumerate(facts, start=1):
                item_id = f"m{i}"
                conn.execute(
                    "INSERT INTO recalls(recall_id, item_id, fact_id, query, created_at) VALUES (?,?,?,?,?)",
                    (recall_id, item_id, row["id"], query, now),
                )
                memories.append(
                    {
                        "id": item_id,
                        "fact_id": row["id"],
                        "text": row["text"],
                        "type": row["type"],
                        "tags": row["tags"],
                        "repo": row["repo"],
                    }
                )
            conn.commit()
            return tool_result(
                {
                    "ok": True,
                    "recall_id": recall_id,
                    "handbooks": handbooks,
                    "memories": memories,
                    "message": "" if (memories or handbooks) else "未召回到相关个人记忆",
                }
            )

        if name == "get_handbook":
            path = find_handbook(str(args.get("name") or ""))
            return tool_result(path.read_text(encoding="utf-8")) if path else tool_result("未找到该手册", True)

        if name == "remember_fact":
            row = insert_fact(conn, str(args.get("text") or ""), "fact", str(args.get("tags") or ""), str(args.get("repo") or ""))
            return tool_result({"ok": True, "id": row["id"]})

        if name == "remember_preference":
            pref = str(args.get("preference") or "").strip()
            scope = str(args.get("scope") or "").strip()
            text = pref if not scope else f"{pref} | scope: {scope}"
            row = insert_fact(conn, text, "preference", str(args.get("tags") or ""))
            return tool_result({"ok": True, "id": row["id"]})

        if name == "remember_troubleshooting":
            parts = [
                f"症状: {args.get('symptom') or ''}",
                f"环境: {args.get('environment') or ''}",
                f"根因: {args.get('root_cause') or ''}",
                f"修复: {args.get('fix') or ''}",
                f"验证: {args.get('verification') or ''}",
            ]
            row = insert_fact(conn, " | ".join(parts), "troubleshooting", "", str(args.get("repo") or ""))
            return tool_result({"ok": True, "id": row["id"]})

        if name == "feedback_memory":
            recall_id = str(args.get("recall_id") or "")
            item_id = str(args.get("id") or "")
            verdict = str(args.get("verdict") or "")
            if verdict not in {"useful", "irrelevant", "wrong"}:
                return tool_result("verdict 只能是 useful / irrelevant / wrong", True)
            rec = conn.execute(
                "SELECT item_id, fact_id FROM recalls WHERE recall_id=? AND (item_id=? OR fact_id=?)",
                (recall_id, item_id, item_id),
            ).fetchone()
            if rec is None:
                return tool_result("找不到对应召回条目", True)
            existing = conn.execute(
                "SELECT verdict FROM feedback WHERE recall_id=? AND item_id=?",
                (recall_id, rec["item_id"]),
            ).fetchone()
            if existing:
                return tool_result({"ok": True, "duplicate": True, "verdict": existing["verdict"]})
            conn.execute(
                "INSERT INTO feedback(recall_id, item_id, verdict, evidence, created_at) VALUES (?,?,?,?,?)",
                (recall_id, rec["item_id"], verdict, str(args.get("evidence") or ""), time.time()),
            )
            if verdict == "useful":
                conn.execute("UPDATE facts SET useful = useful + 1 WHERE id=?", (rec["fact_id"],))
            elif verdict == "irrelevant":
                conn.execute("UPDATE facts SET irrelevant = irrelevant + 1 WHERE id=?", (rec["fact_id"],))
            conn.commit()
            return tool_result({"ok": True})

        return tool_result(f"未找到工具: {name}", True)
    except ValueError as exc:
        return tool_result(str(exc), True)
    except Exception as exc:
        log(f"tool error: {exc}")
        return tool_result(f"个人记忆操作失败: {exc}", True)
    finally:
        conn.close()


def dispatch(msg: dict):
    method, msg_id, params = msg.get("method"), msg.get("id"), msg.get("params") or {}
    if method == "initialize":
        return {
            "jsonrpc": "2.0",
            "id": msg_id,
            "result": {
                "protocolVersion": params.get("protocolVersion") or PROTOCOL_VERSION,
                "capabilities": {"tools": {}},
                "serverInfo": {"name": SERVER_NAME, "version": SERVER_VERSION},
            },
        }
    if method in {"notifications/initialized", "notifications/cancelled"}:
        return None
    if method == "ping":
        return {"jsonrpc": "2.0", "id": msg_id, "result": {}}
    if method == "tools/list":
        return {"jsonrpc": "2.0", "id": msg_id, "result": {"tools": TOOLS}}
    if method == "tools/call":
        return {"jsonrpc": "2.0", "id": msg_id, "result": handle_tool(str(params.get("name") or ""), params.get("arguments") or {})}
    if msg_id is not None:
        return {"jsonrpc": "2.0", "id": msg_id, "error": {"code": -32601, "message": f"Method not found: {method}"}}
    return None


def main() -> None:
    os.umask(0o077)
    connect().close()
    log("started")
    for line in sys.stdin:
        line = line.strip()
        if not line:
            continue
        try:
            res = dispatch(json.loads(line))
            if res is not None:
                sys.stdout.write(json.dumps(res, ensure_ascii=False) + "\n")
                sys.stdout.flush()
        except Exception as exc:
            log(f"dispatch error: {exc}")


if __name__ == "__main__":
    main()
```

保存后给脚本加上可执行权限：

```bash
chmod 700 "$HOME/.personal-memory/mcp/server.py"
```

### 第三步：在 Cursor 中注册 MCP

打开 `~/.cursor/mcp.json`（没有就新建），在 `mcpServers` 下**追加** `personal-memory` 配置。不要删掉你原本已经配好的其他 MCP 服务。

```json
{
  "mcpServers": {
    "personal-memory": {
      "command": "/opt/homebrew/bin/python3",
      "args": [
        "/Users/<你的用户名>/.personal-memory/mcp/server.py"
      ]
    }
  }
}
```

把 `command` 和 `args` 替换成你在环境检查里拿到的真实绝对路径。Cursor 作为 GUI（图形界面程序）从桌面图标启动时，不会加载终端里的 `.zshrc`，写成 `python3` 常常会报找不到命令；填绝对路径能避开这个问题。

### 第四步：配置 `sessionStart` Hook 与全局 Rule

先把会话启动脚本写到 `~/.personal-memory/hooks/session_start.sh`，并在脚本里同样使用 Python 的绝对路径：

```bash
#!/usr/bin/env bash
set +e
cat >/dev/null
/opt/homebrew/bin/python3 - <<'PY'
import json
text = (
    "动手前先查个人记忆：用 personal-memory 的 recall_personal_memory，"
    "那里有个人偏好、本机路径、常用命令、私人踩坑和个人手册。"
    "手册只回目录，要细节用 get_handbook 取全文。查空了也是结论，放手做。"
    "确认后的个人事实用 remember_fact / remember_preference / remember_troubleshooting 写入；"
    "密码、Token、Cookie 不要写入。"
    "使用召回记忆后，用 feedback_memory 携带原 recall_id 和条目 id 评价。"
)
print(json.dumps({"additional_context": text}, ensure_ascii=False))
PY
```

加上可执行权限：

```bash
chmod 700 "$HOME/.personal-memory/hooks/session_start.sh"
```

接着打开 `~/.cursor/hooks.json`（没有就新建），在 `hooks.sessionStart` 数组里**追加**一条记录，保留其他已有钩子：

```json
{
  "version": 1,
  "hooks": {
    "sessionStart": [
      {
        "command": "/Users/<你的用户名>/.personal-memory/hooks/session_start.sh"
      }
    ]
  }
}
```

最后创建全局规则文件 `~/.cursor/rules/personal-memory.mdc`，把 `alwaysApply`（每次对话都自动生效的开关）设为 `true`：

```markdown
---
description: 动手前召回本地 personal-memory
alwaysApply: true
---

# Personal Memory

动手前先查个人记忆：调用 personal-memory 的 `recall_personal_memory`。那里有个人偏好、本机路径、常用命令、私人踩坑和个人手册。

这些时候尤其要查：用户提到「我平时」「上次我怎么配的」「我的习惯」，或问题明显属于本机环境与个人工作流。

手册只回目录，要细节用 `get_handbook` 取全文。查空了也是结论，放手做。

确认后的个人事实用 `remember_fact` / `remember_preference` / `remember_troubleshooting` 写入。密码、Token、Cookie 不要写入。

使用召回记忆后，用 `feedback_memory` 携带原 `recall_id` 和条目 id 评价。
```

## 运行机制与常见误解

很多人配完之后会以为「写好 Rule，Cursor 运行时就会自动帮我跑 MCP」。实际情况不是这样。

运行时生效的过程分三步：

1. **MCP 注册**让 Cursor 启动 `server.py`，把 6 个工具放进 Agent（能自己调工具的 AI 助手）的工具箱。
2. **Rule 与 Hook**在对话开始时，把「先查个人记忆」这段说明塞进模型上下文。
3. **模型决策**看到这段提醒后，主动发起 `recall_personal_memory` 调用。

Rule 和 Hook 都是软提醒，不是硬触发器。如果 MCP 服务启动失败，或者模型在极简问答里没有遵守提示，就不会发生召回。同时配 Hook 和 `alwaysApply` 规则，作用是在某一方没加载时还能留一层提醒。

## 验证方式

### 1. 终端离线冒烟测试

不需要打开 Cursor，先在终端确认脚本能正常握手和输出：

```bash
printf '{"jsonrpc":"2.0","id":1,"method":"initialize","params":{}}\n{"jsonrpc":"2.0","id":2,"method":"tools/list","params":{}}\n' \
  | /opt/homebrew/bin/python3 "$HOME/.personal-memory/mcp/server.py"
```

终端应返回两行 JSON，其中第二行包含全部 6 个工具名。再测一次 Hook：

```bash
printf '{"hook_event_name":"sessionStart"}\n' | "$HOME/.personal-memory/hooks/session_start.sh"
```

终端应输出包含 `additional_context` 的 JSON。

### 2. Cursor 内实测

重启 Cursor（或在 MCP 设置页刷新 `personal-memory`），然后按顺序做四项检查：

1. **空库召回**：新开对话问一个本机环境问题，看 Agent 是否先调了 `recall_personal_memory` 并拿到「未召回到相关个人记忆」。
2. **写入与跨会话回忆**：在对话里说「记住：我的本地笔记目录在 `~/notes`」，等它调完 `remember_preference`；再新开一个对话问「我的本地笔记目录在哪」，验证能准确召回。
3. **手册两段读取**：在 `~/.personal-memory/handbooks/` 下放一篇带 `# 标题` 和 `## 小节` 的 `.md` 文件，新对话提问相关主题，验证先返回目录、再按需调 `get_handbook` 读全文。
4. **断网可用**：关闭网络后重复上面查询，确认本地记忆库照常工作。

## 常见坑与安全边界

- **Cursor 启动报错找不到 Python**：检查 `~/.cursor/mcp.json` 和 `session_start.sh` 里是否写了相对命令 `python3`，全部改成 `which python3` 的绝对路径。
- **MCP 刚连上就断开**：检查自己改动 `server.py` 时有没有在代码里加 `print(...)`。stdio 模式下调试信息必须走 `sys.stderr`。
- **误把敏感信息存进去**：脚本虽然按正则拦了 `password:`、`token=` 这类明显格式，但正则无法覆盖所有写法。账号密码和密钥仍应放在系统钥匙串或权限 `600` 的独立凭据文件里。
- **代理拦截问题**：虽然 stdio 不走网络，但如果后续把服务改成监听 `localhost` 的 HTTP 模式，需要在 Cursor 代理配置里把 `localhost` 和 `127.0.0.1` 放进排除列表。

## 后续扩展方向

这套第一期方案跑顺之后，可以按需要逐步加三项能力：

- **增补删改工具**：在 `server.py` 里增加 `list_memories` 和 `forget_memory`，方便定期清理过时条目。
- **改进中文分词**：当前用正则切词配 `LIKE` 子串做补充匹配，条目超过几百条后，可以给 SQLite 挂中文分词器或改成按双字切分建索引，提升召回精度。
- **定期沉淀个人手册**：当同一主题攒了十几条零散事实，让 AI 汇总成一篇 Markdown 放到 `handbooks/`，后续读起来比零散碎片更省上下文。
