# Official Telegram Bot API 10.5. Use the same C runtime for build and execution.
FROM alpine:3.23@sha256:469c9ea410b9215eaee7976ba6c0639039b444be8e5d638f7abbada189971eb2 AS build
RUN apk add --no-cache build-base clang cmake gperf git linux-headers ninja openssl-dev zlib-dev
WORKDIR /src
RUN git init -q && git remote add origin https://github.com/tdlib/telegram-bot-api.git \
    && git fetch -q --depth=1 origin 5df614c91dab8662cfbb24a501ec89949fdcfebb \
    && git checkout -q --detach FETCH_HEAD \
    && test "$(git rev-parse HEAD)" = 5df614c91dab8662cfbb24a501ec89949fdcfebb \
    && git submodule update --init --recursive --depth 1 \
    && test "$(git -C td rev-parse HEAD)" = f10611ee1f03f91ddae8185483a1ccfd3d664668
RUN CC=clang CXX=clang++ cmake -S . -B /build -G Ninja -DCMAKE_BUILD_TYPE=Release \
    && cmake --build /build --target telegram-bot-api --parallel 2 && strip /build/telegram-bot-api

FROM alpine:3.23@sha256:469c9ea410b9215eaee7976ba6c0639039b444be8e5d638f7abbada189971eb2
RUN apk add --no-cache ca-certificates libstdc++ libssl3 socat zlib
COPY --from=build /build/telegram-bot-api /usr/local/bin/telegram-bot-api
USER nobody:nogroup
ENTRYPOINT ["/usr/local/bin/telegram-bot-api"]
