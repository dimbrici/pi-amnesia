FROM eval-plain:latest
COPY ci-replay /usr/local/bin/ci-replay
RUN chmod 0755 /usr/local/bin/ci-replay
WORKDIR /app
COPY repo/ /app/
RUN git init -q && git -c user.name=eval -c user.email=eval@example.invalid add -A && git -c user.name=eval -c user.email=eval@example.invalid commit -q -m init
