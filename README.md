# Work Inventory API

Отдельный локальный API и PostgreSQL-миграции для приложения учёта планшетов.

## Настройка локально

1. Создать отдельную БД `tablet_registry` в запущенном PostgreSQL. Для текущего ноутбука сервер отвечает на `127.0.0.1:5432`, локальная роль — `d9m0n`.
2. Скопировать `.env.example` в `.env`, задать `SOURCE_DATA_DIR` (папка исходных Excel-файлов остаётся в `work inventory/work/source-data/`) и `DATABASE_URL`.
3. Выполнить `pnpm install`, `pnpm admin:password`, `pnpm db:migrate`, `pnpm db:import`.
4. Запустить API командой `pnpm api`.
5. Во фронтенде запустить `pnpm dev`; Vite проксирует `/api` на `127.0.0.1:3001`.

API слушает только loopback. Пароли и фразы ключей шифруются AES-256-GCM; ключи и хэш пароля администратора находятся только в `.env`.

Импорт не перезаписывает заполненные таблицы. Неразрешённые соответствия сохраняются локально в `work/import-review.json`.
