# Keep kotlinx.serialization serializers for protocol models
-keepattributes *Annotation*, InnerClasses
-dontnote kotlinx.serialization.AnnotationsKt
-keepclassmembers class kotlinx.serialization.json.** {
    *** Companion;
}
-keepclasseswithmembers class kotlinx.serialization.json.** {
    kotlinx.serialization.KSerializer serializer(...);
}
-keep,includedescriptorclasses class com.braid.android.data.protocol.**$$serializer { *; }
-keepclassmembers class com.braid.android.data.protocol.** {
    *** Companion;
}
-keepclasseswithmembers class com.braid.android.data.protocol.** {
    kotlinx.serialization.KSerializer serializer(...);
}
