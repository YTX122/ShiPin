# 火山 Seedance（Zomio 网关）

本次实现通过现有 Zomio 网关转发火山视频任务。不是火山官网直连；官网独立密钥不能默认当成网关密钥使用。

## 本机配置

1. 以管理员身份打开网站的「配置视频服务」。选择「火山 Seedance（Zomio 网关）」。
2. 在密码框填写轮换后的 Zomio 网关密钥，并填写当前网站管理员密码。不要把密钥发到聊天中。
3. 点击「验证密钥并读取模型（不生成）」。仅请求 GET /v1/models，不保存候选密钥、不提交视频。
4. 选择账号返回的 Seedance 模型，或填写网关后台提供的准确模型 ID。选择对应的模型版本。
5. 按需开启真实付费生成并确认预算，然后点「保存配置（不生成）」。密钥只保存在服务进程内存，重启后需重新填写。
6. 到管理后台分配本站生成配额并解除暂停。返回创作页填写提示词、选择素材、确认外传范围后，点击生成才会产生供应商提交。

模型列表认证成功不代表视频权限、余额或真实生成已验收。只有任务成功、结果下载及解码检查通过后，本站才标记成功。

## 协议与范围

- 固定网关域名 zhili.zomio.cn；POST /api/v3/contents/generations/tasks 提交，GET 同路径/{id} 查询。
- Bearer 认证；只向该固定域名发送网关密钥，不接受前端传入任意供应商地址。
- 文生视频、图生视频采用 6/8/10 秒、720p、横屏或竖屏的保守公共参数；Seedance 原生帧率 24 fps。
- 图片使用官方支持的 data:image/...;base64 输入。本站不再要求用户自己处理尺寸：服务端 referenceImage() 会把每张参考图统一成最长边 2048 的 JPEG，宽高比超出 0.4–2.5 时用白边补到区间内，短边过小时同样补齐；单张上限 40 MB，合计 200 MB 内。仅点击生成后才发送。
- 图生视频支持三种互斥用法（火山官方规定不可混用）：首帧（1 张，role=first_frame）、首尾帧（2 张，first_frame + last_frame）、多图参考（role=reference_image，2.5 为 1–30 张，2.0 系列 1–9 张，1.0 不支持）。文生视频可选附带参考图，按多图参考发送。首帧/首尾帧在 2.5 上 ratio 固定 adaptive；多图参考可选任意比例。
- 水印：提交参数 watermark=false（src/server/seedance.ts 的文生/图生与视频参考两条分支），生成的成片不带模型水印。2026-11-09 之前误传 true，旧成品无法事后去除，需重新生成。
- 火山 Seedance 2.x 不接受含真人人脸的参考图，返回 InputImageSensitiveContentDetected.PrivacyInformation。写实风格的 AI 人像也常被拦截。本站会把它翻译成中文说明并释放配额。
- 本机火山通道暂不开放视频生视频。官方视频参考需要公网可读取地址或资产 ID，不接受凭空构造的 localhost 链接、未经核实的视频 Base64 或上传接口。原有 fal 视频生视频通道保留。
- 取消只尝试队列中的任务。运行中的火山任务无法取消；取消请求不承诺免计费。DELETE 的成功响应本身不作为取消证明。
- 提交结果不明不会自动重提。已接受任务会保存供应商编号，重启后仅查询。未完成/待核实任务存在时禁止切换服务、模型或凭据。
- 供应商结果仅允许 https 的 ark-*.tos-cn-beijing.volces.com 主机，不携带供应商密钥下载，不跟随重定向。未知结果域名将安全失败并保留待核实状态，应先核实官方返回域名再调整白名单。

## 正式部署

在服务端秘密管理中设置 VIDEO_PROVIDER=seedance、ZOMIO_API_KEY、ZOMIO_SEEDANCE_MODEL、SEEDANCE_VERSION 与 ENABLE_PAID_GENERATION。Web 与独立 Worker 必须使用同一配置。网页配置在正式模式下只读。不要提交真实 .env，不使用 NEXT_PUBLIC_ 前缀放密钥。

## 依据

火山官方 SDK（提交、查询、删除任务）
https://github.com/volcengine/volcengine-python-sdk/blob/master/volcenginesdkarkruntime/resources/content_generation/tasks.py

火山官方视频生成参数说明
https://www.volcengine.com/docs/82379/1520757

Zomio 公开控制台的视频任务页面声明 /api/v3/contents/generations/tasks 路径。无密钥 GET 该路径收到认证失败仅说明认证入口存在，不是用户视频权限验收。

本次开发不提交真实计费任务、不使用聊天中出现的密钥。后续真实验收需账号可用模型、有效新密钥及用户确认预算。
