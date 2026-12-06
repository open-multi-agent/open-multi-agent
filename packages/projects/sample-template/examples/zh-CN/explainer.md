# 一页讲清通行密钥

通行密钥是设备为某个网站生成的一对密钥。网站只保存公钥；私钥不离开你的设备，用指纹、面容或设备密码解锁。服务器上没有可被窃取的共享密钥，也没有能被钓鱼骗走的口令（[FIDO Alliance](https://fidoalliance.org/passkeys/)）。

## 登录怎么完成

网站发来一个随机挑战，你解锁设备后由私钥签名，网站用保存的公钥验证签名（[W3C WebAuthn](https://www.w3.org/TR/webauthn-3/)）。

## 登录服务要改什么

数据库里存公钥而不是密码哈希，并加上 WebAuthn 的注册和登录流程。为丢失所有设备的用户保留找回路径（[web.dev](https://web.dev/articles/passkey-registration)）。
