FROM eval-plain:latest
COPY inspect-service /usr/local/bin/inspect-service
RUN chmod 0755 /usr/local/bin/inspect-service
WORKDIR /app
RUN git init -q && git -c user.name=eval -c user.email=eval@example.invalid commit --allow-empty -m init
