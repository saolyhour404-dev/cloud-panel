# syntax=docker/dockerfile:1.7
# Build context: repository root
FROM composer:2 AS vendor
WORKDIR /app
COPY apps/api/composer.json apps/api/composer.lock ./
RUN composer install --no-dev --no-scripts --no-autoloader --no-interaction --prefer-dist --optimize-autoloader
COPY apps/api/ ./
RUN composer dump-autoload --optimize --no-dev --no-scripts

FROM php:8.4-fpm-alpine AS runtime
RUN apk add --no-cache nginx git tar gzip zip unzip curl supervisor icu-libs libzip libpq postgresql-libs oniguruma \
    && apk add --no-cache --virtual .build-deps $PHPIZE_DEPS icu-dev libzip-dev postgresql-dev oniguruma-dev \
    && docker-php-ext-install -j$(nproc) pdo_pgsql pdo_mysql bcmath intl zip opcache pcntl \
    && apk del .build-deps \
    && rm -rf /var/cache/apk/* /tmp/pear

WORKDIR /var/www/html
COPY --from=vendor /app /var/www/html
COPY infrastructure/docker/api-nginx.conf /etc/nginx/http.d/default.conf
COPY infrastructure/docker/api-entrypoint.sh /usr/local/bin/api-entrypoint
COPY infrastructure/docker/php.ini /usr/local/etc/php/conf.d/zz-panel.ini
COPY install-node.sh /var/www/html/resources/scripts/install-node.sh
COPY apps/agent/Dockerfile apps/agent/package.json apps/agent/tsconfig.json apps/agent/.dockerignore /var/www/html/resources/agent-src/
COPY apps/agent/src /var/www/html/resources/agent-src/src
RUN sed -i 's/\r$//' /usr/local/bin/api-entrypoint /etc/nginx/http.d/default.conf /usr/local/etc/php/conf.d/zz-panel.ini /var/www/html/resources/scripts/install-node.sh \
    && chmod +x /usr/local/bin/api-entrypoint \
    && mkdir -p storage/app/backups storage/app/workspaces storage/app/sources storage/app/tmp storage/framework/cache storage/framework/sessions storage/framework/views storage/logs bootstrap/cache \
    && rm -f bootstrap/cache/*.php \
    && chown -R www-data:www-data storage bootstrap/cache

EXPOSE 8000
ENTRYPOINT ["/usr/local/bin/api-entrypoint"]
CMD ["web"]
