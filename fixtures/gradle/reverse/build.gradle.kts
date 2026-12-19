plugins {
    `default-convention`
    scala
}

dependencies {
    implementation(libs.scala3.library)
}

tasks.withType<ScalaCompile>().configureEach {
    scalaCompileOptions.additionalParameters.add("-java-output-version:21")
}
