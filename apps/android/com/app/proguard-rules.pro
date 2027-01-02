# SafeDrop Proguard Rules

# BouncyCastle provider: registered and resolved by JCA algorithm/provider names at runtime
-keep class org.bouncycastle.** { *; }
-dontwarn org.bouncycastle.**

# App core (crypto/network/storage models)
-keep class com.safedrop.mobile.core.** { *; }

# Gson reflection on TypeToken and model fields
-keepattributes Signature
-keepattributes *Annotation*
-keepattributes EnclosingMethod
-keepattributes InnerClasses
-keep class com.google.gson.reflect.TypeToken { *; }
-keep class * extends com.google.gson.reflect.TypeToken
-keepclassmembers,allowobfuscation class * {
    @com.google.gson.annotations.SerializedName <fields>;
}
-keep class com.google.gson.JsonObject { *; }
-keep class com.google.gson.JsonElement { *; }
-dontwarn com.google.gson.**

# OkHttp / Okio optional TLS providers
-dontwarn okhttp3.**
-dontwarn okio.**
-dontwarn org.conscrypt.**
-dontwarn org.openjsse.**
-dontwarn javax.annotation.**

# ML Kit barcode scanning
-keep class com.google.mlkit.** { *; }
-dontwarn com.google.mlkit.**

# ViewBinding generated classes
-keep class com.safedrop.mobile.databinding.** { *; }

# ZXing QR generation
-keep class com.google.zxing.** { *; }
