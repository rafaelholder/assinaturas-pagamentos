# syntax=docker/dockerfile:1
# Uma imagem, três processos: API (dist/main.js), worker (dist/worker.js) e migrações
# (dist/migrar.js). O simulador do gateway (dist/simulador/main.js) também sai daqui, só para
# desenvolvimento e CI. Imagens base fixadas por digest (o Dependabot propõe as atualizações).

FROM node:26-alpine@sha256:df75aada7d777a1df91caffb68473c444bd6c9704280d878e6d66b4f638a58d3 AS build
WORKDIR /src
COPY package.json package-lock.json .npmrc ./
# Scripts de instalação desligados: nenhuma dependência de produção precisa deles.
RUN --mount=type=cache,target=/root/.npm npm ci --ignore-scripts --no-audit --no-fund
COPY tsconfig.json tsconfig.build.json ./
COPY src/ src/
RUN npm run build \
 && npm prune --omit=dev --ignore-scripts

FROM node:26-alpine@sha256:df75aada7d777a1df91caffb68473c444bd6c9704280d878e6d66b4f638a58d3
# Mesma lição do projeto de estoque: a imagem oficial pode atrasar uma correção do Alpine.
# Em execução só o node é necessário: npm, npx, corepack e yarn saem da imagem (em 17/12/2026 o
# Trivy achou 22 CVEs HIGH no tar embutido no npm da imagem base). O Trivy no CI confere.
RUN apk upgrade --no-cache \
 && rm -rf /usr/local/lib/node_modules/npm /usr/local/lib/node_modules/corepack \
           /usr/local/bin/npm /usr/local/bin/npx /usr/local/bin/corepack /opt/yarn* \
           /usr/local/bin/yarn /usr/local/bin/yarnpkg \
 && addgroup -S -g 10001 app && adduser -S -D -H -u 10001 -G app app
WORKDIR /app
ENV NODE_ENV=production
COPY --from=build /src/package.json ./
COPY --from=build /src/node_modules/ node_modules/
COPY --from=build /src/dist/ dist/
COPY drizzle/ drizzle/
USER 10001:10001
EXPOSE 3000 9000
CMD ["node", "dist/main.js"]
