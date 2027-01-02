ARG BASE_IMAGE=golang:bookworm
FROM ${BASE_IMAGE}

RUN mkdir -p /code /workspace \
    && chown 1000:1000 /code /workspace

WORKDIR /workspace
USER 1000:1000
CMD ["sleep", "300"]
