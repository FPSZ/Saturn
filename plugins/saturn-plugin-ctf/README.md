# 多题并行编排模式

用 `saturn --mode ctf@1` 打开工作区。把各任务放在根目录的直属子目录内。模式会识别 `README.md`、`description.md`、`challenge.md`、`description.txt` 或 `README.txt`，并列出其余直属文件。

- `ctf_scan_workspace` 同步目录。用 `ctf_board_init` 设置活动标题和起止时间，并获取本地看板链接。
- `ctf_board_update` 记录用户安排的分工、进展、分值和产物。任务记录保存在 `.saturn/sessions/<sessionId>/plugins/ctf/board.json`。
- `ctf_record_fact`、`ctf_record_hypothesis` 与 `ctf_query_ledger` 按任务操作 Ledger。主会话传入 `challengeId`，已绑定工作目录的子会话使用其目录对应的任务。
- `ctf_platform_connect` 接受 CTFd、GZCTF 或 CTF Plus（`ctfplus`）的登录信息。GZCTF 需要 `gameId`，原生部署通常使用登录 Cookie；CTF Plus 支持通过主站账号密码自动完成比赛节点 SSO 换票，或直接使用比赛节点 Cookie / Agent Token。平台启用验证码或登录加密时，使用已获得的有效 Cookie 或 Token。
- `ctf_platform_sync` 导入平台比赛元信息、任务说明、分值、完成状态及同源附件（支持可选 `downloadAttachments` 与 `challengeIds` 过滤）。附件写入对应任务的 `attachments/`。
- `ctf_platform_instance` 管理动态题目容器（`start` / `renew` / `stop`），同步更新看板连接信息并推送 SSE（不支持动态容器接口的 CTFd 实例将返回结构化 `PLATFORM_UNSUPPORTED`）。
- `ctf_platform_submit` 提交题解 flag 并应用三道本地护栏（单题错误答案去重、`5000ms` 最小间隔限流、`auto_submit` 二次确认门控），成功后自动标记看板为 `solved` 并写入脱敏 Ledger 记录。

看板监听 `127.0.0.1`，随 Host 关闭。重启后调用 `ctf_board_init` 即可打开已保存的看板。平台会话保存在 Host 内存中，重启后可重新连接。
