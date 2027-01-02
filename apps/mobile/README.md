# SafeDrop 手机端（Flutter + Rust）

SafeDrop 的第二个 Android 客户端：Flutter 负责界面，Rust 负责局域网里的 UDP 设备发现。
它与 `apps/android/com` 下的 Kotlin 客户端并存，传输复用桌面端的 HTTPS 门户，不另起协议。

## 做什么

- 局域网发现：Rust 库（`native/src/lib.rs`）收桌面 hub 的 UDP beacon，忽略广播里伪造的地址，再经 FFI 交给 Dart。
- 手动连接：只接受局域网 IPv4 与 HTTPS 端口，`portal(host)` 会拒绝回环、公网与非法端口。
- 界面：黑色、白蓝两套静态玻璃主题，外加护眼模式与五种色调（海蓝、薄荷、鸢紫、玫瑰、琥珀）的独立切换器，选择会被记住。
- 连接：把目标门户（`https://<ip>:8900/portal`）交给系统浏览器打开，配对在门户里完成。

## 目录

```
apps/mobile/
├── lib/main.dart        # 全部 Flutter 界面、主题与色调
├── native/src/lib.rs    # Rust：UDP 发现，导出 C ABI 供 Dart FFI 调用
├── native/Cargo.toml    # cdylib，许可证引用仓库根 LICENSE（MITNC-1.1）
└── test/widget_test.dart
```

## 构建与测试

```bash
cd apps/mobile/native
cargo build --release --target aarch64-linux-android
cargo build --release --target x86_64-linux-android

cd apps/mobile
flutter pub get
flutter test                 # 手动地址校验、窄屏布局、主题与色调
flutter build apk --debug --no-pub --target-platform android-arm64,android-x64
flutter build apk --release --no-pub --target-platform android-arm64
```

正式包（release）只打包 `arm64-v8a` 的 Flutter 引擎与 Rust `libsafedrop_lan.so`，不再包含 x86_64 与 armeabi-v7a；debug 构建保持 arm64-v8a + x86_64 不变，供模拟器调试。Gradle 在 release 构建任务下把 `abiFilters` 限制为 `arm64-v8a`，且 x86_64 的 Rust 库只加入 debug 的 jniLibs，即使不带 `--target-platform` 构建 release 也不会打入其他 ABI。

如果本机 Android SDK 里的 CMake 配置缺失，Flutter 打包会失败；把 `ANDROID_NDK_HOME`
指向一份完整的 NDK（本机用的是临时目录里的 `android-ndk-r25b`）再构建即可，不必改动原 SDK。

## 状态

`flutter test` 与 APK 构建通过；debug 产物包含 ARM64 与 x86_64 的 Rust 库，release 产物只包含 ARM64。
真实手机上的发现、互传没有实机验证。
