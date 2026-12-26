FROM node:24-bookworm-slim
WORKDIR /opt/nativebot
COPY src ./src
COPY examples ./examples
COPY package.json ./
RUN chmod -R a+rX /opt/nativebot
USER node
ENV NATIVEBOT_DIR=/bot NATIVEBOT_HOME=/data NATIVEBOT_HOST=0.0.0.0
EXPOSE 8787
ENTRYPOINT ["node", "src/cli.ts"]
CMD ["start"]
