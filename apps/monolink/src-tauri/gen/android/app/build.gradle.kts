import java.util.Properties
import org.jetbrains.kotlin.gradle.dsl.JvmTarget

plugins {
    id("com.android.application")
    id("org.jetbrains.kotlin.android")
    id("rust")
}

val tauriProperties = Properties().apply {
    val propFile = file("tauri.properties")
    if (propFile.exists()) {
        propFile.inputStream().use { load(it) }
    }
}

val monolinkPhysicalQa = providers.gradleProperty("monolinkPhysicalQa")
    .map { it.toBooleanStrict() }.orElse(false).get()

val monolinkNearbyQa = providers.gradleProperty("monolinkNearbyQa")
    .map { it.toBooleanStrict() }.orElse(false).get()
check(!(monolinkNearbyQa && monolinkPhysicalQa)) { "Nearby listing and physical pairing testers are separate." }

if (monolinkPhysicalQa || monolinkNearbyQa) {
    check(gradle.startParameter.taskNames.isNotEmpty() &&
          gradle.startParameter.taskNames.all { it.endsWith("Debug", ignoreCase = true) }) {
        "MonoLink physical tester packaging only accepts explicit Debug tasks."
    }
}
println("MonoLink physical tester identity selected: $monolinkPhysicalQa")

android {
    compileSdk = 36
    namespace = "com.monolith.monolink"
    ndkVersion = "27.2.12479018"
    buildToolsVersion = "36.0.0"
    defaultConfig {
        applicationId = when {
            monolinkNearbyQa -> "com.monolith.monolink.nearbyqa"
            monolinkPhysicalQa -> "com.monolith.monolink.lanqa"
            else -> "com.monolith.monolink"
        }
        manifestPlaceholders["monoLinkLauncherLabel"] = when {
            monolinkNearbyQa -> "MONOLINK Nearby QA"
            monolinkPhysicalQa -> "MONOLINK QA"
            else -> "@string/monolink_app_name"
        }
        minSdk = 26
        targetSdk = 36
        versionCode = tauriProperties.getProperty("tauri.android.versionCode", "1").toInt()
        versionName = tauriProperties.getProperty("tauri.android.versionName", "1.0")
    }
    buildTypes {
        getByName("debug") {
            isDebuggable = true
            isJniDebuggable = true
            isMinifyEnabled = false
            packaging {
                jniLibs.keepDebugSymbols.add("*/arm64-v8a/*.so")
                jniLibs.keepDebugSymbols.add("*/armeabi-v7a/*.so")
                jniLibs.keepDebugSymbols.add("*/x86/*.so")
                jniLibs.keepDebugSymbols.add("*/x86_64/*.so")
            }
        }
        getByName("release") {
            optimization {
               enable = true
            }
            proguardFiles(
                *fileTree(".") {
                  include("**/*.pro")
                  exclude("build/**")
                }.files.toTypedArray()
            )
        }
    }
    if (monolinkNearbyQa) {
        sourceSets.getByName("main").java.srcDirs("../../../../discovery-qa/src", "src/nearbyQa/java")
    }
    compileOptions {
        sourceCompatibility = JavaVersion.VERSION_1_8
        targetCompatibility = JavaVersion.VERSION_1_8
    }
    buildFeatures {
        buildConfig = true
    }
}


kotlin {
    compilerOptions {
        jvmTarget = JvmTarget.JVM_1_8
    }
}

rust {
    rootDirRel = "../../../"
}

dependencies {
    implementation("androidx.webkit:webkit:1.14.0")
    implementation("androidx.appcompat:appcompat:1.7.1")
    implementation("androidx.activity:activity-ktx:1.10.1")
    implementation("com.google.android.material:material:1.12.0")
}

apply(from = file("tauri.build.gradle.kts"))
