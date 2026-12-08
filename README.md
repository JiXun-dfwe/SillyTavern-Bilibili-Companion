# SillyTavern Bilibili Companion

一个为 SillyTavern（酒馆）打造的移动端与桌面端兼容的 B 站伴侣扩展（前端扩展 + 服务端中转插件），支持边和 AI 聊天边刷 B 站。

## 功能特性

- **双端自适应小窗**
  - **手机端**：半屏悬浮（默认下移留出酒馆顶部栏），上下横杠可自由拖动位置与高度，不遮挡底部聊天输入框。
  - **电脑端**：侧边“小手机”悬浮窗，支持拖拽移动位置、拖动右下角自由调整宽高，也可一键切换全屏。
- **后台播放 & 圆形悬浮球**
  - 支持**“仅音频”**模式与**“边聊边听”**可拖动迷你条，点击迷你条上的圆形按钮可二次缩小成小圆球挂在屏幕边缘，轻点恢复。
  - 接入浏览器 `MediaSession`，支持锁屏/耳机控制切歌与暂停。
- **视频、番剧与直播**
  - 首页推荐、热门榜、全站排行、番剧索引、热门直播，以及对应分类的关键词搜索（支持输入 `BV` 号直达）。
  - 后端支持 HTTP `Range` 分片、MP4 单流及 HLS（`.m3u8` + 分片）代理，兼容 iOS Safari 与安卓/桌面浏览器（桌面端自动按需加载 `hls.js` 播直播）。
  - 支持多 P / 番剧选集切换与自动连播。
- **弹幕、评论区与扫码登录**
  - 支持视频/番剧进度同步弹幕与直播实时弹幕（可一键开启或关闭）。
  - 视频页优先展示评论（按热度/按时间排序、置顶与 UP 赞过标记、楼中楼预览）；播放时视频固定顶部，暂停后下滑或点击“展开评论”可全屏看评论。
  - 内置无外部依赖的 B 站扫码登录（支持复制登录链接），登录后自动保存 `SESSDATA` 以获取完整评论与个性化推荐。

## 安装方法

本插件包含**前端扩展**和**后端中转插件**两部分（零第三方 npm 依赖）：

### 1. 安装前端扩展
在 SillyTavern 扩展管理中点击 **Install Extension**，填入仓库地址：
```text
https://github.com/JiXun-dfwe/SillyTavern-Bilibili-Companion
```
（或手动将本仓库文件放入 `public/scripts/extensions/third-party/Bilibili-Companion/`）

### 2. 安装后端代理插件
1. 将本仓库中的 `plugins/bilibili-proxy/` 文件夹复制到酒馆根目录的 `plugins/` 下（即 `plugins/bilibili-proxy/index.mjs`）。
2. 打开酒馆根目录的 `config.yaml`，将 `enableServerPlugins` 修改为：
   ```yaml
   enableServerPlugins: true
   ```
3. **重启 SillyTavern 服务端**并刷新浏览器即可在右下角看到粉色的 **“B站”** 按钮（也可在魔法棒扩展菜单或扩展设置中打开）。
