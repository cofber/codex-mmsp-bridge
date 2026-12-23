# MMSP 协议桥（MMSP Bridge）

aicode 的一个插件，在本机开个小桥，把 aicode 发的 Chat Completions 请求翻译成 MMSP 的 /stream 协议，再转给上游。

## 能干啥

- 聊天、图片输入、工具调用、签名回放
- 上游地址和 Key 在插件设置页里填，默认上游是 go.penguin.ooo，可以改
- 本机桥只监听 127.0.0.1，不对外开端口

## 安装

去 Releases 下 `adcc.mmsp-bridge_1.2.0.zip`，在 aicode 的插件里装上，再去设置页填上游地址和 Key。需要 Node.js 22 以上。

## 构建

```bash
npm install
npm run build
```

自测：`npm run selftest`。

自己用的小插件，顺手开源。MIT。
