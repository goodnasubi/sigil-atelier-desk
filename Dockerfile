# Sigil Atelier 先行原型（段3・暫定構成）の配布イメージ。
# 1) sigil 処理系をピン留めした版からビルドする  2) Node 22 の実行イメージに sigil と本体だけを入れる。
# 秘密情報・ホストのパスは含めない。許可ワークスペースは起動時に引数で渡し、読み取り専用でマウントする。

ARG SIGIL_REPO=https://github.com/goodnasubi/sigil.git
# 動作確認済みの版（変更するときは CI の docker 試験を通すこと）
ARG SIGIL_REV=d2053e1d4dfb9fff51e281a1fb69398cf0280693
# sigil の入手元の段（既定 sigil-built。ビルド済みを使うときは下の説明を参照）
ARG SIGIL_SOURCE=sigil-built
# 実行イメージ。sigil のビルド段（rust:1-bookworm）と glibc を揃えるため bookworm のままにする
ARG NODE_IMAGE=node:22-bookworm-slim

FROM rust:1-bookworm AS sigil-build
ARG SIGIL_REPO
ARG SIGIL_REV
RUN git init /src && cd /src \
 && git remote add origin "$SIGIL_REPO" \
 && git fetch --depth 1 origin "$SIGIL_REV" \
 && git checkout --detach FETCH_HEAD \
 && cargo build --release --locked --bin sigil

FROM scratch AS sigil-built
COPY --from=sigil-build /src/target/release/sigil /sigil

# 既定は上でビルドした sigil。ビルド済みの sigil を使うときは、`sigil` を含むディレクトリを名前付きコンテキストで渡す:
#   docker build --build-context localsigil=<dir> --build-arg SIGIL_SOURCE=localsigil .
FROM ${SIGIL_SOURCE} AS sigil-source

FROM ${NODE_IMAGE}
COPY --from=sigil-source /sigil /usr/local/bin/sigil
WORKDIR /app
COPY package.json ./
COPY src ./src
COPY public ./public
# 非 root（node ユーザー）で動かす。/workspace は読み取り専用マウントの置き場所
USER node
ENV NODE_ENV=production
EXPOSE 8080
# 起動時の引数で許可ワークスペースを明示する（既定は /workspace）。--trust-base は受け付けない
ENTRYPOINT ["node", "src/server.mjs", "--host", "0.0.0.0", "--port", "8080", "--sigil-bin", "/usr/local/bin/sigil"]
CMD ["--allow-dir", "/workspace"]
