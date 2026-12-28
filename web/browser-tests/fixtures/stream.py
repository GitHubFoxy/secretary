#!/usr/bin/python3
import json, sys, time
from pathlib import Path

home = Path.home()
thread = 'test'
turn = 'current'
def send(**msg):
    print(json.dumps(msg), flush=True)

def item(method, **params):
    send(method=method, params=dict(threadId=thread, turnId=turn, **params))

def answer(parts, pause=False):
    item('item/started', item=dict(type='agentMessage', id='answer', phase='final_answer', text=''))
    for i, part in enumerate(parts):
        item('item/agentMessage/delta', itemId='answer', delta=part)
        if pause and i == 2:
            while not (home / 'resume').exists():
                time.sleep(.025)
        time.sleep(.16)
    item('item/completed', item=dict(type='agentMessage', id='answer', phase='final_answer', text=''.join(parts)))
    item('turn/completed', turn=dict(id=turn, status='completed'))

for line in sys.stdin:
    msg = json.loads(line)
    if 'id' not in msg: continue
    method = msg['method']
    def ok(**result):
        send(id=msg['id'],result=result)
    if method in ['thread/start','thread/resume']:
        ok(thread=dict(id=thread))
    elif method == 'turn/start':
        text = msg['params']['input'][0]['text']
        if (home / 'hold').exists():
            (home / 'pending').touch()
            while (home / 'hold').exists():
                time.sleep(.025)
        ok(turn=dict(id=turn,status='inProgress'))
        if 'маршрут' in text:
            answer(['Начнём с набережной. ', 'Затем заглянем в старый город. ', 'Вот план прогулки.\n\n'] +
                   [f'{i+1}. {place} — {detail}.\n\n' for i,(place,detail) in enumerate([
                    ('Набережная','встретим рассвет у воды'),('Старый мост','посмотрим на панораму города'),
                    ('Сквер','отдохнём в тени лип'),('Музей','зайдём на выставку городских фотографий'),
                    ('Площадь','найдём часы на башне'),('Кофейня','попробуем местную выпечку'),
                    ('Пешеходная улица','пройдём мимо старых домов'),('Рынок','купим фрукты для пикника'),
                    ('Парк','пройдём по аллее к озеру'),('Пристань','посмотрим на лодки'),
                    ('Галерея','посетим выставку живописи'),('Смотровая площадка','увидим весь маршрут сверху'),
                    ('Театр','заглянем во внутренний двор'),('Фонтан','сделаем остановку у воды'),
                    ('Ботанический сад','пройдём по дорожке к оранжерее'),('Маяк','заглянем на смотровой балкон'),
                    ('Лестница','спустимся к променаду'),('Библиотека','зайдём в читальный зал'),
                    ('Ротонда','посмотрим на старый вокзал'),('Арка','свернём в тихий переулок'),
                    ('Дворик','полюбуемся мозаикой'),('Собор','осмотрим фасад и колокольню'),
                    ('Ярмарка','зайдём в мастерскую'),('Бульвар','отдохнём на скамейке'),
                    ('Пляж','пройдём вдоль берега'),('Мыс','встретим закат')
                   ])] + ['\nНа весь путь отведите четыре часа.'], True)
        elif 'Внеси' in text:
            follow = []
        else:
            answer(['Да, ', 'встретимся ', 'у входа ', 'в парк.'])
    elif method=='turn/steer':
        follow.append(msg['params']['input'][0]['text'])
        ok(turnId=turn)
        if len(follow)==2:
            answer(['Учёл оба уточнения. ', ' и '.join(follow)])
    else: ok()
