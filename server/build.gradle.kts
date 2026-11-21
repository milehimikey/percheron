// The Axon-backed ledger service. Optional: percheron's TypeScript core and its
// file ledger need none of this. The Axon Server connector below is part of the
// commercial Axoniq Framework; running it beyond development needs your own
// Axoniq licence.
plugins {
    kotlin("jvm") version "2.2.21"
    kotlin("plugin.spring") version "2.2.21"
    id("org.springframework.boot") version "3.4.0"
    id("io.spring.dependency-management") version "1.1.6"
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

dependencyManagement {
    imports {
        mavenBom("org.axonframework:axon-framework-bom:5.2.0")
    }
}

dependencies {
    implementation("org.springframework.boot:spring-boot-starter-web")
    implementation("org.axonframework.extensions.spring:axon-spring-boot-starter")
    implementation("io.axoniq.framework:axon-server-connector:5.2.0")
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

tasks.test {
    useJUnitPlatform()
}
