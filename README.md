# MANSUR AI OS

Локальная текстовая версия на основе React-интерфейса JARVIS. Диалоги сохраняются в SQLite. Обычный запуск использует MockProvider, который показывает передачу ответа по частям без сети и аккаунтов.

## Windows 11

1. Установите Node.js **24 LTS** и актуальный Microsoft Edge или Google Chrome. Откройте PowerShell в корне проекта.
2. Установите зафиксированные зависимости без lifecycle-скриптов и соберите интерфейс.

   ```powershell
   npm.cmd ci --ignore-scripts
   npm.cmd run build
   ```

3. Задайте отдельную локальную парольную фразу длиной от 16 символов и запустите сервер.

   ```powershell
   $env:MANSUR_LOCAL_PASSWORD = [System.Net.NetworkCredential]::new('', (Read-Host 'Пароль локальной сессии' -AsSecureString)).Password
   $env:MANSUR_PROVIDER = 'mock'
   npm.cmd start
   ```

4. Откройте [http://127.0.0.1:8787](http://127.0.0.1:8787) и войдите с этой парольной фразой. Используйте ровно этот адрес. В интерфейсе можно переключить язык и облегчённую графику. Если порт занят, проверьте, запущен ли другой экземпляр MANSUR.
5. После остановки сервера через Ctrl+C очистите переменную PowerShell.

   ```powershell
   Remove-Item Env:MANSUR_LOCAL_PASSWORD -ErrorAction SilentlyContinue
   ```

PowerShell-команды предназначены для Windows 11. Приёмку на Windows и физическом ПК с 16 ГБ предстоит выполнить. История по умолчанию находится в игнорируемом каталоге `.mansur-data`. Переменная `MANSUR_DATA_DIR` позволяет выбрать отдельный каталог приложения. Назначайте ему каталог, предназначенный исключительно для MANSUR.

## Подключение OpenAI

По умолчанию можно проверять все возможности интерфейса с MockProvider. После отдельного решения об использовании облачного сервиса задайте пароль локальной сессии, проектный API-ключ и ID доступной модели с поддержкой Responses API. Значения вводятся в текущем PowerShell, без сохранения в Git или сборку.

```powershell
$env:MANSUR_PROVIDER = 'openai'
$env:MANSUR_OPENAI_MODEL = Read-Host 'ID модели Responses API'
$env:OPENAI_API_KEY = [System.Net.NetworkCredential]::new('', (Read-Host 'Проектный API-ключ OpenAI' -AsSecureString)).Password
npm.cmd start
```

После остановки очистите переменные.

```powershell
Remove-Item Env:OPENAI_API_KEY, Env:MANSUR_LOCAL_PASSWORD, Env:MANSUR_PROVIDER, Env:MANSUR_OPENAI_MODEL -ErrorAction SilentlyContinue
```

Используйте отдельный проектный ключ с минимально необходимыми полномочиями. Ключ никогда не требуется для сборки frontend. Адаптер отправляет инструкции и ограниченный текстовый контекст хода в OpenAI. `store: false` относится к состоянию Responses. Политика обработки и хранения поставщика применяется отдельно. [OpenAI Data Controls](https://developers.openai.com/api/docs/guides/your-data)

## Проверки и границы

```sh
npm run lint
npm test
npm run build
npm audit --package-lock-only
```

Этап 1 поддерживает одну локальную учётную запись и один выполняющийся ход одновременно. Токен сессии живёт в памяти вкладки. После обновления страницы потребуется повторный вход. Голос, внешние каналы и доступ к локальным ресурсам через инструменты запланированы на последующие этапы.

- [Архитектура и будущие интеграции](docs/ARCHITECTURE.md)
- [Безопасность](docs/SECURITY.md)
- [План и критерии приёмки](docs/ROADMAP.md)

## Лицензия

Производная от [JARVIS](https://github.com/adewaskar/jarvis), copyright © 2026 Aditya Dewaskar. Исходный [текст MIT](LICENSE) сохранён. Музыка из исходного проекта хранится вместе с [атрибуцией Kevin MacLeod](public/audio/CREDITS.md).
