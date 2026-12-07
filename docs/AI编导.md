# AI 编导

侧栏「AI 创作」下面的新页面。用户写一句想法、传图片或一段参考视频，选一个文本模型，编导写出分镜脚本；分镜可以逐镜改、逐镜或批量生成（走原有任务队列和配额），也可以整条导入编辑器。下半页是技能库。

## 三种用法

- 优化提示词：没有附件时默认。把一句想法扩成完整提示词，适合多镜叙事时拆成 2–6 镜。
- 看图写脚本：附图片（最多 6 张）。模型直接看图，分镜里用 `refs` 标出哪一镜参考哪张图；生成时按「多图参考」发送，保留分镜的画幅。
- 拆解视频风格：附 1 段视频。聊天模型不收视频，所以服务端先用 ffmpeg 做场景检测算剪辑点（只看前 120 秒），再抽最多 8 张关键帧，连同统计一起发给模型。模型输出一张「风格卡」（存库，可在其他对话里复用）和新脚本。只看画面，听不到声音。

已有分镜后再发文字，默认是「接着改」：服务端把当前版本分镜（含手动修改）一起发给模型，模型返回完整新版本。每个版本都保留，右侧可切换 v1 / v2。

## 模型

列表实时读 `https://zhili.zomio.cn/v1/models` 里 `kind=text` 的模型，和视频生成共用同一把网关密钥。常用模型置顶：gpt-6.1-sol、gpt-6.1-terra、kimi-k3、qwen3.8-max、deepseek-v4.1-flash。网关没有 `gpt-6.1` 这个 ID（调用返回 model_disabled），所以列表里没有它。

「自动」：优化提示词用 deepseek-v4.1-flash，其他用 gpt-6.1-sol（`src/server/chat.ts` 的 `AUTO`）。服务端校验每次请求的模型：必须在网关列表里、没被管理员停用、附件时必须能看图。

2026-11-09 实测（同一条短请求）：deepseek 首字约 1.7 秒；gpt-6.1-sol 看图首字约 23 秒；qwen 拆视频首字约 19 秒；kimi 追问首字约 13 秒。五个常用模型都能看图。kimi 会在响应里带本窗口额度百分比，选择器上显示「本窗口剩 N%」。

## 计费与限流

文本对话不扣视频生成配额。每人每分钟 6 次、每天 200 次（环境变量 `DIRECTOR_PER_MINUTE` / `DIRECTOR_PER_DAY`）。管理后台「AI 编导」面板可暂停整个功能、按模型停用、看近 24 小时调用次数和 token。只有在分镜里点「生成」才预占配额，每镜 1 次，确认弹窗里要勾选同意。服务端同时最多 3 个未完成任务，批量生成的其余镜头在页面里排队，离开页面会暂停排队。

## 技能库

内置技能写在 `src/shared/skills.ts`（随代码版本走），用户技能存在 `skills` 表。用户可以建草稿、发布、设封面（用自己素材库的图片，发布后其他成员能看到封面）、设推荐模型、默认时长和画幅。技能正文只有作者本人能看到，其他成员只能使用。管理员可以对其他成员隐藏某个已发布技能。

技能正文和风格卡会包在 `<skill>` / `<style>` 标签里发给模型，并声明不能改变生成限制和输出格式；正文里任何试图闭合这些标签的写法会被去掉（`fence()`）。

## 分镜格式

模型在回复末尾输出 ```storyboard 代码块（严格 JSON）。`src/shared/director.ts` 的 `parseReply` 宽松解析：时长按当前视频模型范围夹紧（Seedance 2.5 是 4–30 秒），画幅不在列表里时取简报画幅或 16:9，`refs` 只保留合法序号，镜头重新编号。流式时代码块隐藏，显示「正在写分镜…」。

## 数据

`db/001_init.sql` 末尾新增：`conversations`、`messages`、`skills`、`skill_favorites`、`skill_uses`、`style_cards`、`chat_usage`，以及设置 `director_paused`、`director_disabled_models`。都是 `CREATE TABLE IF NOT EXISTS`，启动时自动建表。

回复在服务端生成，浏览器断开也会继续写完并保存；服务重启导致的半截回复会标为「没写完」，可点「重新生成」。

## 文件

- 服务端：`src/server/chat.ts`（网关文本模型、流式解析、错误翻译）、`src/server/vision.ts`（图片压缩、视频剪辑点与关键帧）、`src/server/director.ts`（全部 `/api/director/*` 路由）
- 共享：`src/shared/director.ts`（分镜 schema、解析、系统提示词、单镜生成参数）、`src/shared/director-timeline.ts`（分镜转时间线）、`src/shared/skills.ts`
- 前端：`Director.tsx`、`DirectorParts.tsx`（模型选择器、简报、markdown）、`StoryboardPanel.tsx`、`SkillLibrary.tsx`、`DirectorAdmin.tsx`；样式在 `globals.css` 末尾「AI 编导」区块
- 测试：`tests/director.test.ts`（17 项）

## 2026-11-09 真实生成试跑

用户授权生成 1 镜（Seedance 2.5、4 秒、9:16、720p，文生视频）。从沙箱提交了两次，网关都返回 HTTP 502（第一次的原始报错被自动核对覆盖，第二次抓到了）。两次都核对过网关任务列表，没有新任务；配额账本是 reserve 后 release，没有扣费。用一个不存在的模型 ID 做同样的提交，网关 3 秒内返回 403，说明本站的提交链路没问题，502 出在网关或它的上游。下次试之前，先在用户自己电脑上的页面点一次「生成这一镜」，看是否同样 502。

## 输入框里的三种模式（2026-11-10）

三个标签是一个单选组：优化提示词、看图写脚本、拆解视频风格。点哪个哪个亮，附件类型会覆盖它——附了图就是看图写脚本，附了视频就是拆解视频风格；点「优化提示词」会清空附件回到纯文本。

附件放进消息后立刻显示缩略图，不依赖素材库列表刷新：`Director.tsx` 里的 `fresh` 保存刚上传、父组件还没回传的 Asset，`attached` 只存 id，两者互补。支持三种入口：加号菜单（上传 / 从素材库选）、把文件拖进输入框（`.dr-drop` 覆盖层）、在输入框里直接 Ctrl+V 粘贴图片或视频。图片最多 6 张，参考视频 1 段，超出的会被提示并保留最新选的那几张。

## 沙箱里怎么验这一页

这台 Linux 沙箱没有 Next 的原生 SWC 包，`next dev` 要么走 WASM（不支持 Turbopack）要么极慢，所以用 esbuild 单独糊一个页面：`/tmp/work/harness` 的 `index.tsx` 原样引入 `Director.tsx`，只把 `./client`、`./Studio` 换成 stub（`build.mjs` 里的 onResolve 插件按模块名拦截，改路径也不用管），`@/` 别名指到 `F:\Video\src`，`window.__fakeApi` / `__fakeStream` 顶掉后端。产物 `out/index.html` 直接给 playwright-core 打开截图。

chrome-headless-shell 缺 `libXdamage.so.1`，apt 连不上外网时可以用 gcc 自己造一个导出同名空函数的库：

```bash
gcc -shared -fPIC -o /tmp/libXdamage.so.1 -Wl,-soname,libXdamage.so.1 xd.c   # 只声明空的 XDamage* 函数，不要用 int 声明
LD_LIBRARY_PATH=/tmp node shot.mjs
```

函数必须用 `void XDamageQueryExtension(void) {}` 这样定义；写成 `int XDamageQueryExtension();` 只是引用，链接出的是未定义符号，chrome 会报 symbol lookup error。

单元测试要在可写目录里跑：`/tmp/work/vt3` 里 `npm install vitest@3`，软链 `src`、`tests`、`db`，否则 `db/001_init.sql` 的相对路径解析会跑到别处。

## 读取链接和本机视频（2026-11-11）

输入框里直接粘贴就行：抖音 / 小红书 / 快手 / B 站 / TikTok / YouTube / 微博的分享文字或链接（`v.douyin.com/…`、`xhslink.com/…` 这类短链、整段「复制打开抖音，看看…」都认），任意带视频的网页，视频直链（mp4 / m3u8），或本机路径（`D:\素材\参考 视频.mp4`，带空格也行）。也可以把链接从浏览器地址栏拖进输入框，或用「+」→「从链接读取」。文件照旧拖进来上传。

发送后服务端先把链接读成素材（进素材库，同一个链接 24 小时内复用），再走「拆解视频风格」；图文笔记会读成最多 6 张图走「看图写脚本」。每条消息只读第 1 个链接；已经附了视频时不读链接。每人每小时最多 30 个新链接（`LINKS_PER_HOUR`）。

读取顺序（`src/server/linkfetch.ts`），前一步拿不到就下一步：

1. 本机路径：只在本机模式（`RUNTIME_MODE=local`）可用，复制进素材库。
2. 视频直链：直接下载（m3u8 用 ffmpeg 拉流）。
3. 页面 HTML：读 `__INITIAL_STATE__` / `RENDER_DATA` / `_ROUTER_DATA` / og 标签里的视频地址、文案、话题、点赞数。
4. yt-dlp（可选，`pip install yt-dlp` 或设 `YTDLP_PATH`）：B 站、YouTube、TikTok、小红书视频笔记最稳。会带上 Zomio 浏览器导出的 cookies（`data/browser/cookies.txt`），也可以用 `YTDLP_COOKIES` 指定自己的 cookies.txt。
5. 真浏览器：用这台电脑的 Edge / Chrome（`LINK_BROWSER_PATH` 可指定），独立的 Zomio 资料夹 `data/browser/profile`，不碰你自己的浏览器。打开页面，读页面自己的接口（抖音 `aweme/detail`、小红书 note feed）和网络里的视频流；抖音只认这条视频自己的数据，不会把预加载的别的视频当成它。遇到滑块验证 / 登录墙，本机模式会弹出可见窗口让你拖拼图或扫码，最多等 3 分钟。
6. 边播边录：平台始终不给文件（MSE / 加密流）时，在浏览器里用 MediaRecorder 录最多 2 分钟；录不到就逐帧截图拼成无声视频。消息里会标「边播边录」，模型也会被告知画质和时间码可能有偏差。

都失败时报错会写清楚试过哪几步、怎么改：先在「+」→「平台登录」里登录一次该平台，或手机录屏后拖进来。

平台登录：「+」菜单里每个平台一个按钮，点了会在这台电脑上弹出该平台登录页，扫码登录后关掉窗口即可，cookie 存在 `data/browser/`（git 忽略），之后浏览器和 yt-dlp 都用这个身份。绿色勾表示已登录（小红书游客也会拿到 `web_session`，以 `0300` 开头的不算登录）。服务器部署弹不出窗口，只能配 `YTDLP_COOKIES`。

安全：链接只允许公网 http(s)，每一跳重定向都检查，内网 / 本机地址 / 带账号密码的链接一律拒绝（`assertPublicUrl`）。单个视频上限 1 GB、30 分钟；HEVC / AV1 / webm / mkv 会转成 H.264 MP4 再入库。

### 拆解更细了

- 镜头拼条：不再是 8 张孤立关键帧，而是最多 8 个镜头、每个镜头一张「开头 | 中间 | 结尾」三帧横拼图（`shotPlan`：镜头少就每镜一张，多了保留开头两镜和最后一镜、中间均匀取；超过 8 秒的长镜头切成几段）。模型能从三帧变化看出推拉摇移、环绕、变速。全部剪辑点时间码以文字发给模型。网关在约 12 张图时会 502，所以上限是 8。
- 口播转写（可选）：网关没有音频接口、聊天模型也不收音频，所以用 `TRANSCRIBE_URL` + `TRANSCRIBE_KEY` + `TRANSCRIBE_MODEL`（任何 OpenAI 兼容的 `/audio/transcriptions`，如硅基流动 SenseVoice、Groq whisper），或本机 `pip install faster-whisper`（`WHISPER_MODEL` 默认 small）。都没有就只看画面。yt-dlp 拿到的字幕会直接当转写用。`TRANSCRIBE=off` 关闭。
- 页面信息：标题、作者、文案、话题、BGM、点赞 / 评论 / 收藏 / 分享一起发给模型。
- 视频模式的系统提示词要求先输出「逐镜拆解」表格（时间码 / 景别 / 机位 / 运镜 / 剪辑与转场 / 特效调色花字 / 画面），用户说「一比一复刻」时镜头数、时长、景别、运镜、转场顺序一一对应。
- 网关某个模型在大请求上 502 / 连不上时（还没出字），自动换下一个能看图的模型重试，最多 3 个，状态栏会说「改用 xx」。

### 相关文件

`src/shared/links.ts`（识别链接、平台、给模型的摘要）、`src/server/link-parse.ts`（纯解析：抖音 aweme、小红书 note、og 标签、网络流挑选、cookies.txt）、`src/server/linkfetch.ts`（分层读取、浏览器、登录窗口、缓存表 `link_imports`）、`src/server/transcribe.ts`、`tests/links.test.ts`（24 项）。接口：`GET /api/director/links`（本机能力与登录状态，`?refresh` 重新检测工具），`POST /api/director/links/login {platform}`。流事件新增 `attachments`（链接读完后把视频挂到用户那条消息上）。

### 2026-11-11 沙箱实测

B 站 MV 走 yt-dlp 44 秒读完（1080p 212 秒，带点赞数和话题）；MDN 直链 mp4 11 秒；小红书视频笔记走 yt-dlp 8 秒；小红书图文笔记 yt-dlp 不支持，浏览器能拿到 5 张图和点赞数，但沙箱 IP 连续访问后被重定向到登录页；抖音 `video/7639244573378561017` 沙箱 IP 每次都被滑块拦，第二次加载时 `aweme/detail` 有时会放行，拿到过 60 秒 720p 原片和完整文案（「致敬传奇张雪摩托」，#张雪机车 #820rr）。机房 IP 风控比家用宽带严得多，在你自己电脑上登录一次抖音 / 小红书后应当稳定得多。


## 「分镜格式没能解析」修复与逐帧拆解（2026-11-11 晚）

**原因**：用户那条抖音一比一复刻的回复写了 22 镜，旧解析器限制最多 20 镜，超了就整条作废，提示「分镜格式没能解析」。JSON 本身是好的。现在：

- 最多 40 镜（`MAX_SHOTS`），超出只截掉后面的并提示，不再整条作废。
- JSON 修复更宽：去掉 // 和 /* */ 注释（字符串里的 URL 不动）、尾逗号、外层多包一层 ```json、键名用了中文引号。
- 解析失败时说清原因：不是合法 JSON / 没有 shots / 每镜提示词太短。
- 以前保存的失败回复，打开对话时会用新规则重读一次，能读就自动补上分镜（旧的那条 22 镜现在能直接显示）。
- 新字段 `keep`：生成时长 `duration` 必须是模型允许的整数（4–30 秒），复刻快切时另写成片保留秒数（如 0.93）。分镜面板显示「成片取 0.93 秒」和成片总长；导入编辑器时自动裁切。

**分析改为逐帧扫描**（`src/server/video-scan.ts`，思路来自用户的 video-style-recreation 技能）：

1. 一遍 ffmpeg 读完分析范围内的每一帧（160 px 代理）：场景变化分、平均亮度、饱和度。22.8 秒 / 684 帧约 1 秒。
2. 闪帧：亮度突变（≥50）、持续 ≤0.15 秒、随后回到原画面 → 记为闪帧（白闪 / 反相 / 黑闪），不算剪辑点。参考广告实测：F046 单帧反相、F156–F159 四帧反相，与技能里人工逐帧记录一致。
3. 镜头表：每镜时间（左闭右开）、帧号（含首尾）、亮度、饱和度、在哪张联系表第几格。
4. 联系表：每格左上角印帧号和时间，横屏 5×4、竖屏 7×2，最多 6 张（网关约 12 张图会 502）。每镜至少一格，长镜给开头 / 中间 / 结尾，每个闪帧单独一格；放不下时先减细节再减镜头，保留开头两镜和最后一镜，没上表的镜头在镜头表里标「未上表」，模型被要求不编画面。
5. 没有口播转写时，提示词明确要求不写原片曲名 / BPM / 卡点结论。

**内置技能「参考视频拆解与风格复刻」**（`builtin-style-recreation`，商业广告分类）：从 `D:\桌面\摩托\shipin\skills\video-style-recreation` 提炼出适合聊天模型的规则——观察 / 解释 / 建议三分、按镜头用途做产品转换、参考图分工、每镜一个动作一个运镜、摩托车连续性约束、生成与后期分工、整片固定段 + 逐镜段的提示词结构。脚本和写文件那部分由 Zomio 的逐帧扫描代替。

测试：`tests/storyboard-repair.test.ts`（含那条 22 镜真实回复 `tests/fixtures/reply-22-shots.md`）、`tests/video-scan.test.ts`。

**网关 502 的另一个原因**：gpt-6.1-sol 收到多张图时，不带 `reasoning_effort` 会先静默思考 60 秒以上，网关约 66 秒就回 `502 upstream_connect_failed`。带 `reasoning_effort: "low"` 后首字 15–25 秒。`chat.ts` 的 `effortFor()` 对 ≥2 张图的轮次自动用模型支持的 low 档（`DIRECTOR_EFFORT=default` 关掉，`DIRECTOR_EFFORT=medium` 改档位）。
