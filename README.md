# Planner

Vue 3 / Vite frontend із Supabase Auth і PostgreSQL. Planner підтримує разові завдання «Так / Ні» та «Кількість».

```sh
npm ci
npm test
npm run build
```

Налаштування frontend див. у [`.env.example`](.env.example). Не використовуйте ключ `service_role` у браузері. Quantity вимкнено за замовчуванням; для ввімкнення задайте `VITE_PLANNER_QUANTITY_ENABLED=true` під час збірки після перевірки всіх v2 RPC.

Для SQL-перевірок потрібні **ізольований локальний PostgreSQL** і Node-модуль `pg`. Задайте `PLANNER_TEST_PG_URL` як URL з явною loopback-адресою, портом і шляхом `/postgres`; за потреби задайте `PLANNER_TEST_PG_MODULE` як шлях до локального модуля `pg`. Тестовий обліковий запис PostgreSQL має створювати тимчасові БД і ролі. Скрипт не читає `.env.local` і відхиляє хмарні адреси.

```sh
node scripts/check-planner-task-management.mjs
node scripts/check-planner-task-management.mjs --quantity
```

Другий запуск перевіряє чисте встановлення, upgrade з legacy-даними, проміжний schema-only стан, матрицю Quantity і старий Boolean API після обох нових міграцій.

Для браузерного smoke зберіть production frontend окремо з `VITE_PLANNER_QUANTITY_ENABLED=true` і `false`, локальними `VITE_SUPABASE_URL=http://127.0.0.1:19873` та синтетичним `VITE_SUPABASE_PUBLISHABLE_KEY`. Для кожної збірки задайте `PLANNER_BUILD_DIR`, відповідне значення `PLANNER_BROWSER_QUANTITY`, шлях до Chromium/Chrome у `PLANNER_CHROME` і до наявного модуля `playwright-core` у `PLANNER_BROWSER_MODULE`. Запустіть `node scripts/check-planner-quantity-browser.cjs`. Тест обмежений loopback і підміняє весь Supabase HTTP.

Контракти й перевірки: [звіт виправлень](PLANNER_QUANTITY_FIXES_REPORT.md), [первинний аудит](PLANNER_QUANTITY_AUDIT_REPORT.md) та [початковий звіт реалізації](PLANNER_QUANTITY_IMPLEMENTATION_REPORT.md).
