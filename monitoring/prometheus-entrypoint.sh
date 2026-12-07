#!/bin/sh
# Prometheus 启动入口：把环境变量里的网关 token 写入文件后再启动 prometheus
# 这样 bearer_token_file 配置可以安全地读取文件（不进 config）
if [ -n "$GATEWAY_TOKEN" ]; then
  echo "$GATEWAY_TOKEN" > /etc/prometheus/gateway-token
  chmod 600 /etc/prometheus/gateway-token
fi
exec /bin/prometheus "$@"
