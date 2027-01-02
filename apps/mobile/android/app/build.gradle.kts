plugins {
    id("com.android.application")
    // The Flutter Gradle Plugin must be applied after the Android and Kotlin Gradle plugins.
    id("dev.flutter.flutter-gradle-plugin")
}

val releaseBuildRequested = gradle.startParameter.taskNames.any { it.contains("Release") }

android {
    namespace = "com.safedrop.safedrop_glass"
    compileSdk = 36
    ndkVersion = "25.1.8937393"
    ndkPath = System.getenv("ANDROID_NDK_HOME")
    sourceSets["main"].jniLibs.srcDir(layout.buildDirectory.dir("rustLibs").get().asFile)
    sourceSets["debug"].jniLibs.srcDir(layout.buildDirectory.dir("rustLibsX86_64").get().asFile)
    sourceSets["main"].assets.srcDir(layout.buildDirectory.dir("licenseAssets").get().asFile)

    compileOptions {
        sourceCompatibility = JavaVersion.VERSION_17
        targetCompatibility = JavaVersion.VERSION_17
    }

    defaultConfig {
        // TODO: Specify your own unique Application ID (https://developer.android.com/studio/build/application-id.html).
        applicationId = "com.safedrop.safedrop_glass"
        // You can update the following values to match your application needs.
        // For more information, see: https://flutter.dev/to/review-gradle-config.
        minSdk = 24
        ndk {
            abiFilters.clear()
            if (releaseBuildRequested) {
                abiFilters.add("arm64-v8a")
            } else {
                abiFilters.addAll(listOf("arm64-v8a", "x86_64"))
            }
        }
        targetSdk = 36
        // Uses the version code from pubspec.yaml. When using split APKs, 1000 * ABI_VERSION
        // is added automatically by Flutter. (https://developer.android.com/studio/build/configure-apk-splits#configure-APK-versions)
        // You can force using the value of versionCode by specifying the `-P force-version-code-ignoring-abi=true`
        // flag during build.
        versionCode = flutter.versionCode
        versionName = flutter.versionName
    }

    buildTypes {
        release {
            // TODO: Add your own signing config for the release build.
            // Signing with the debug keys for now, so `flutter run --release` works.
            signingConfig = signingConfigs.getByName("debug")
        }
    }
}

kotlin {
    compilerOptions {
        jvmTarget = org.jetbrains.kotlin.gradle.dsl.JvmTarget.JVM_17
    }
}

flutter {
    source = "../.."
}

val nativeDir = file("../../native")
val licenseAssets = tasks.register<Sync>("copyProjectLicense") {
    from(file("../../../../LICENSE"))
    into(layout.buildDirectory.dir("licenseAssets"))
}
tasks.named("preBuild") { dependsOn(licenseAssets) }
val requestedPlatforms = (project.findProperty("target-platform") as String?)
    ?.split(",")
    ?.map { it.trim() }
    ?.filter { it.isNotEmpty() }
for ((abi, target) in mapOf("arm64-v8a" to "aarch64-linux-android", "x86_64" to "x86_64-linux-android")) {
    val platform = if (abi == "arm64-v8a") "android-arm64" else "android-x64"
    if (requestedPlatforms != null && platform !in requestedPlatforms) continue
    val nativeBuild = tasks.register<Exec>("buildRust_$abi") {
        workingDir(nativeDir)
        val ndk = System.getenv("ANDROID_NDK_HOME") ?: android.sdkDirectory.resolve("ndk/25.1.8937393").path
        val host = when {
            System.getProperty("os.name").startsWith("Windows") -> "windows-x86_64"
            System.getProperty("os.name").startsWith("Mac") -> "darwin-x86_64"
            else -> "linux-x86_64"
        }
        val suffix = if (host.startsWith("windows")) ".exe" else ""
        environment("CARGO_TARGET_" + target.uppercase().replace("-", "_") + "_LINKER",
            "$ndk/toolchains/llvm/prebuilt/$host/bin/clang$suffix")
        environment("RUSTFLAGS", "-C link-arg=--target=${target}24 -C link-arg=-Wl,-z,max-page-size=16384")
        environment("CARGO_TARGET_DIR", nativeDir.resolve("target"))
        commandLine("cargo", "build", "--locked", "--release", "--target", target)
        inputs.files(fileTree(nativeDir.resolve("src")), nativeDir.resolve("Cargo.toml"), nativeDir.resolve("Cargo.lock"))
        outputs.file(nativeDir.resolve("target/$target/release/libsafedrop_lan.so"))
    }
    val bundleNative = tasks.register<Sync>("bundleRust_$abi") {
        dependsOn(nativeBuild)
        from(nativeDir.resolve("target/$target/release/libsafedrop_lan.so"))
        val libsDir = if (abi == "arm64-v8a") "rustLibs" else "rustLibsX86_64"
        into(layout.buildDirectory.dir("$libsDir/$abi"))
    }
    tasks.named("preBuild") { dependsOn(bundleNative) }
}

