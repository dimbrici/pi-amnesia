FROM eval-pi-amnesia:latest
COPY inspect-service /usr/local/bin/inspect-service
RUN chmod 0755 /usr/local/bin/inspect-service
WORKDIR /app
RUN git init -q && git commit --allow-empty -m init
