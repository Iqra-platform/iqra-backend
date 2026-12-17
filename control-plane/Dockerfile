FROM eclipse-temurin:21-jdk AS build
WORKDIR /src/control-plane
COPY control-plane/gradlew control-plane/build.gradle control-plane/settings.gradle ./
COPY control-plane/gradle/ gradle/
COPY control-plane/src/main/ src/main/
COPY packages/contracts/generated/limits.json /src/packages/contracts/generated/limits.json
COPY packages/contracts/messages/ /src/packages/contracts/messages/
RUN chmod +x gradlew && ./gradlew --no-daemon bootJar

FROM eclipse-temurin:21-jre
WORKDIR /app
COPY --from=build /src/control-plane/build/libs/*.jar /app/control-plane.jar
USER 10001:10001
EXPOSE 8080
ENTRYPOINT ["java", "-XX:MaxRAMPercentage=65", "-jar", "/app/control-plane.jar"]
