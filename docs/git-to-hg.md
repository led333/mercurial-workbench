# С Git на Mercurial

## Что меняется

- **Коммит в Hg называется changeset.** Обычная основная ветка называется `default`. Текущего родителя рабочей копии можно посмотреть через `hg parents`. В командах `.` обозначает текущую ревизию. Для обмена ссылками на коммиты используй хеши, поскольку номера ревизий локальны.
- **Bookmark ближе всего к ветке Git.** Активный bookmark движется вместе с новыми коммитами. Имя **именованной ветки** записывается в каждый её коммит и появляется в истории с первым коммитом. У именованной ветки может быть несколько **heads**, то есть последних коммитов расходящихся линий. [Bookmarks в Mercurial](https://mercurial-scm.org/help/commands/bookmarks)
- **Подготовка коммита.** В Git `add` помещает выбранную версию файла в индекс. В Hg `add` начинает отслеживать новый файл, а обычный `hg commit` включает изменения отслеживаемых файлов. Для коммита отдельных файлов укажи их пути после сообщения.

## Аналоги команд

| Задача | Git | Mercurial | В расширении |
| --- | --- | --- | --- |
| Посмотреть статус и правки | `git status`, `git diff` | `hg status`, `hg diff` | **Changes**, нажми на файл для diff |
| Посмотреть историю | `git log --graph --oneline` | `hg log -G` | **Mercurial History** |
| Посмотреть текущую ветку и коммит | `git branch --show-current`, `git log -1` | `hg branch`, `hg parents` | Ветка или bookmark и хеш в строке состояния |
| Добавить файл и сделать коммит | `git add FILE`, `git commit -m "Сообщение"` | `hg add FILE`, `hg commit -m "Сообщение"` | **Track File** или `+` в заголовке **Untracked**, затем **Commit** |
| Записать удаление файла с диска | `git add -u -- FILE` | `hg remove --after FILE` | **Record Deletion** или `+` в заголовке **Changes** |
| Начать новую линию работы | `git switch -c NAME` | `hg bookmark NAME` или `hg branch NAME` и первый коммит | **Create Bookmark** или **Create Named Branch** |
| Переключиться | `git switch NAME` | `hg update --check NAME` | **Switch Branch or Bookmark** |
| Получить коммиты | `git fetch` | `hg pull` | **Pull Changesets Only** |
| Получить коммиты и обновить файлы | `git pull --ff-only` | `hg pull`, затем `hg update --check REV` к проверенному потомку | **Pull and Update** |
| Отправить текущую работу | `git push` | `hg push -B NAME` для bookmark, `hg push -r .` для текущего коммита | **Push Current Changeset** |
| Слить линии работы | `git merge REV` | `hg merge --rev REV`, затем `hg commit` | **Merge into Current Changeset**, затем **Commit** |
| Перенести свои коммиты | `git rebase REV` | `hg rebase --dest REV` | **Rebase Current Line of Changesets** |
| Восстановить отдельный файл | `git restore FILE` | `hg revert FILE` | Команда Hg в терминале |
| Сбросить незакоммиченные правки | `git reset --hard HEAD` | `hg update --clean .` | **Reset Working Copy** |
| Отменить эффект коммита | `git revert REV` | `hg backout --no-commit --rev REV`, затем `hg commit` | Правый клик по коммиту → **Back Out This Changeset**, затем **Commit** |

- **Pull и push.** `hg pull` получает коммиты и оставляет родителя рабочей копии на месте. **Pull and Update** продвигает чистую рабочую копию, когда у текущей линии есть подходящий потомок. При расхождении выбери merge или rebase. Для первой отправки именованной ветки используй **Push New Named Branch** (`hg push --new-branch -r .`). [Pull](https://mercurial-scm.org/help/commands/pull), [Push](https://mercurial-scm.org/help/commands/push)
- **Конфликты и rebase.** После исправления файла используй **Mark as Resolved** (`hg resolve --mark FILE`). Затем сделай merge-коммит или выбери **Continue Rebase**. Для CLI можно включить rebase на один запуск через `hg --config extensions.rebase= rebase --dest REV`. Mercurial защищает коммиты в фазе `public` от rebase. [Rebase](https://mercurial-scm.org/help/commands/rebase), [Фазы](https://mercurial-scm.org/help/topics/phases)
- **Отмена.** **Reset Working Copy** после подтверждения отбрасывает незакоммиченные правки рабочей копии и сохраняет существующие коммиты. Для отмены уже сделанного коммита **Back out this changeset** подготовит обратные правки для проверки и нового коммита. [Update](https://mercurial-scm.org/help/commands/update), [Backout](https://mercurial-scm.org/help/commands/backout)

## Первый коммит на bookmark

1. Создай bookmark командой `hg bookmark try-hg` или через **Switch Branch or Bookmark → Create Bookmark**.
2. Измени отслеживаемый файл и посмотри diff.
3. Сделай `hg commit -m "Уточнить описание"` или выбери **Commit**.
4. Если для репозитория настроен remote, отправь bookmark через `hg push -B try-hg` или **Push Current Changeset**, пока bookmark активен.
