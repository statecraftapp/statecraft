# Stateless gateway for platforms that assign one public hostname per service
# (such as Railway without a custom domain). Gives the isolated canvas + Play
# origin its own platform URL and forwards requests over the private network to
# the main Statecraft container while keeping the incoming Host header intact.
FROM caddy:2-alpine
COPY Caddyfile /etc/caddy/Caddyfile
ENV PORT=8080
EXPOSE 8080
