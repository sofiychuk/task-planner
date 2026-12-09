# Planner

Vue 3 / Vite frontend із Supabase Auth і PostgreSQL. Planner підтримує разові завдання «Так / Ні» та «Кількість».

```sh
npm ci
npm test
npm run build
```

Налаштування frontend див. у [`.env.example`](.env.example). Не використовуйте ключ `service_role` у браузері.

Для SQL-перевірок потрібні **ізольований локальний PostgreSQL** і Node-модуль `pg`. Задайте `PLANNER_TEST_PG_URL` як URL з явною loopback-адресою, портом і шляхом `/postgres`; за потреби задайте `PLANNER_TEST_PG_MODULE` як шлях до локального модуля `pg`. Тестовий обліковий запис PostgreSQL має створювати тимчасові БД і ролі. Скрипт не читає `.env.local` і відхиляє хмарні адреси.

```sh
node scripts/check-planner-task-management.mjs
node scripts/check-planner-task-management.mjs --quantity
```

Другий запуск перевіряє чисте встановлення, upgrade з legacy-даними, матрицю Quantity і старий Boolean API після обох нових міграцій. Порядок розгортання, обмеження й ручні сценарії — у [звіті Quantity](PLANNER_QUANTITY_IMPLEMENTATION_REPORT.md).
