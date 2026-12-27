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

Так само запускається `node scripts/check-planner-lifecycle-browser.cjs`. Для повного suite з нативним IndexedDB запустіть `node scripts/check-planner-command-journal-browser.cjs` зі збіркою Quantity on. `PLANNER_OTHER_BUILD_DIR` може вказувати на збірку off для тесту двох прапорців на одному origin. У всіх трьох браузерних сценаріях `PLANNER_ENGINE=chromium|firefox|webkit` обирає встановлений рушій; для окремого прогону Boolean-журналу зі збіркою off задайте `PLANNER_BOOLEAN_ONLY=true`. Локальний SQL suite Lifecycle: `node scripts/check-planner-task-management.mjs --quantity --lifecycle`.

**Розгортання журналу v2:** оновіть або закрийте всі вкладки зі старим кодом. IndexedDB переходить на v2 однією транзакцією: ключ UUID стає канонічним, а збережені аргументи RPC не переписуються. Якщо інша вкладка блокує оновлення, закрийте її та перезавантажте Planner; допуск до RPC не обходить цю помилку. Уже допущений старою вкладкою виклик не можна відкликати оновленням БД.

Не очищайте IndexedDB або старі ключі Boolean і Quantity під час розгортання: клієнт читає legacy-джерела без автоматичного видалення. Перед ручним очищенням припиніть старі записи й перевірте, що журнал врахував payload кожного ключа. Зникнення legacy-ключа не розв’язує конфлікт. Невирішені варіанти, докази й суперечливі гілки можна переглянути та скопіювати без RPC; карантин не має TTL або ручного розблокування.

«Звірити зі списком» читає дані; прийняття знайденого збігу закриває чернетку лише за явним підтвердженням, залишаючи payload і докази в журналі. «Звірити точним повтором» може виконати мутацію, але повторює початкову команду без нового UUID. `draft_missing` для legacy-завершення сам по собі не дозволяє створити нове завдання.

Закритий запис зберігає початковий намір для експорту, якщо згодом з’явиться конфлікт. Якщо попередня версія вже стерла аргументи, експорт позначає їх недоступними. Legacy-спробу історичної Boolean-корекції можна точно повторити незалежно від прапорця Quantity; поки її результат невідомий, нова корекція тієї самої задачі не надсилається.

Якщо IndexedDB недоступна, створення не надсилається; введення лишається у формі. Історію Boolean можна переглядати; звичайні Boolean-операції не залежать від журналу створення. Запис історичної корекції вже використовував окремий v2-намір із зафіксованими UUID запиту, версією і payload. Без можливості довговічно записати цей намір корекція безпечно не надсилається. Для збереження корекцій без IndexedDB знадобиться окремий довговічний механізм допуску (наприклад, погоджений серверний протокол), а не повтор без квитанції.

Контракти й перевірки: [звіт виправлень](PLANNER_QUANTITY_FIXES_REPORT.md), [первинний аудит](PLANNER_QUANTITY_AUDIT_REPORT.md) та [початковий звіт реалізації](PLANNER_QUANTITY_IMPLEMENTATION_REPORT.md).
