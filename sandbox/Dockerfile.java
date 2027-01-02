ARG BASE_IMAGE=eclipse-temurin:21-jdk
FROM ${BASE_IMAGE}

RUN mkdir -p /code /workspace \
    && chown 1000:1000 /code /workspace

COPY --chown=root:root scripts/judge-build-java /usr/local/bin/judge-build-java
RUN chmod 0755 /usr/local/bin/judge-build-java

WORKDIR /workspace
USER 1000:1000
CMD ["sleep", "300"]
