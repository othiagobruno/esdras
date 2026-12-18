# API do Esdras: um binário Go estático (SQLite embutido, sem CGO) numa imagem mínima.
FROM golang:1.27-alpine AS build
WORKDIR /src
COPY go.mod go.sum ./
RUN go mod download
COPY . .
RUN CGO_ENABLED=0 go build -trimpath -ldflags="-s -w" -o /out/esdras-api .

FROM alpine:3.22
RUN apk add --no-cache ca-certificates tzdata
COPY --from=build /out/esdras-api /usr/local/bin/esdras-api
# /data guarda o banco (SQLite), os arquivos de áudio e os segredos gerados: monte um volume aqui.
ENV PORT=8080 DATA_DIR=/data
VOLUME /data
EXPOSE 8080
CMD ["esdras-api"]
