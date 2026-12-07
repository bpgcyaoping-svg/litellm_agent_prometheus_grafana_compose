# LiteLLM 网关：直接使用官方镜像，配置以只读方式挂载
# 容器内端口固定 4000
FROM ghcr.io/berriai/litellm:main-stable

# 健康检查：调用容器内的 /health/liveliness
HEALTHCHECK --interval=15s --timeout=5s --retries=10 \
  CMD python -c "import urllib.request,sys; sys.exit(0 if urllib.request.urlopen('http://127.0.0.1:4000/health/liveliness').status==200 else 1)" || exit 1

EXPOSE 4000

# 启动命令：配置以 volume 方式挂载，不在镜像里
CMD ["--config", "/app/config.yaml", "--port", "4000"]
