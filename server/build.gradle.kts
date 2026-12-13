// The ledger service, on UmaDB. Optional: percheron's TypeScript core and its
// file ledger need none of this. The service speaks UmaDB's gRPC protocol
// through code generated here from UmaDB's own definitions
// (src/main/proto/umadb/v1), so it needs no client library.
import com.google.protobuf.gradle.id

plugins {
    kotlin("jvm") version "2.2.21"
    kotlin("plugin.spring") version "2.2.21"
    id("org.springframework.boot") version "3.4.0"
    id("io.spring.dependency-management") version "1.1.6"
    id("com.google.protobuf") version "0.10.1"
}

group = "dev.percheron"
version = "0.1.0-SNAPSHOT"

java {
    toolchain {
        languageVersion = JavaLanguageVersion.of(21)
    }
}

kotlin {
    compilerOptions {
        freeCompilerArgs.add("-Xjsr305=strict")
    }
}

repositories {
    mavenCentral()
}

extra["jackson-bom.version"] = "2.22.0"
// Docker 29 refuses the API version older Testcontainers releases ask for.
extra["testcontainers.version"] = "1.21.4"

// gRPC and the protobuf it is built against. The compiler below is the same
// protobuf version as the runtime, which generated code requires.
val grpcVersion = "1.86.0"
val protobufVersion = "3.25.9"

dependencyManagement {
    imports {
        mavenBom("io.grpc:grpc-bom:$grpcVersion")
    }
}

dependencies {
    implementation("org.springframework.boot:spring-boot-starter-web")
    implementation("io.grpc:grpc-netty-shaded")
    implementation("io.grpc:grpc-protobuf")
    implementation("io.grpc:grpc-stub")
    implementation("com.google.protobuf:protobuf-java:$protobufVersion")
    implementation("org.neo4j.driver:neo4j-java-driver")
    implementation("org.jetbrains.kotlin:kotlin-reflect")
    implementation("com.fasterxml.jackson.module:jackson-module-kotlin")
    implementation("tools.jackson.module:jackson-module-kotlin:3.2.0")

    testImplementation("org.springframework.boot:spring-boot-starter-test")
    testImplementation(kotlin("test"))
    testImplementation("org.junit.jupiter:junit-jupiter")
    testImplementation("org.testcontainers:neo4j")
    testImplementation("org.testcontainers:junit-jupiter")
}

protobuf {
    protoc {
        artifact = "com.google.protobuf:protoc:$protobufVersion"
    }
    plugins {
        id("grpc") {
            artifact = "io.grpc:protoc-gen-grpc-java:$grpcVersion"
        }
    }
    generateProtoTasks {
        all().forEach { task ->
            task.plugins {
                // Without the @Generated annotation, which would need javax.annotation on the classpath.
                id("grpc") { option("@generated=omit") }
            }
        }
    }
}

tasks.test {
    useJUnitPlatform()
}
