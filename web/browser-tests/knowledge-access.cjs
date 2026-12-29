// node browser-tests/knowledge-access.cjs <временная сборка web>
const { chromium } = require('playwright-core');
const assert = require('node:assert/strict');
const path = require('node:path');
const { test } = require('node:test');

test('Разрешения для быстрых ответов привязаны к текущему hello', async () => {
  const browser = await chromium.launch({executablePath:'/usr/bin/chromium'});
  try {
    const page = await browser.newPage({viewport:{width:390,height:844}, hasTouch:true, isMobile:true, serviceWorkers:'block'});
    page.setDefaultTimeout(7000);
    const errors = [], commands = [];
    page.on('pageerror', e => errors.push(e.message));
    await page.route('**/*', route => {
      const {pathname} = new URL(route.request().url());
      if (pathname === '/' || pathname.startsWith('/assets/') || pathname === '/build-version.json')
        return route.fulfill({path:path.join(process.argv[2], pathname === '/' ? 'index.html' : pathname)});
      return route.fulfill({json:{}});
    });
    let socket, capability = false, replyHost = 'alpha', fail = false;
    const person = {id:2,name:'Ментор'};
    const question = 'Какая у меня завтра тренировка?';
    const legacy = {...person,key:'sport',labels:null,questions:[question],revision:4,zone:'UTC',expires:null};
    let grants = [legacy], epoch = 12;
    await page.routeWebSocket('**/ws', ws => {
      socket = ws;
      const send = msg => ws.send(JSON.stringify(msg));
      ws.onMessage(raw => {
        const {requestId,...cmd} = JSON.parse(raw);
        if (!cmd.type.startsWith('knowledge'))
          return send({type:'reply',requestId,text:'',messages:[],queue:[],hasMore:false});
        commands.push(cmd);
        if (fail) return send({type:'error',requestId,message:'Версия изменилась'});
        if (cmd.type === 'knowledgeGrant')
          grants.push({...person,key:cmd.key,zone:cmd.zone,labels:cmd.labels,questions:null,revision:0,expires:null});
        if (cmd.type === 'knowledgeRevoke') {
          grants = grants.filter(g => g.key !== cmd.key);
          epoch++;
        }
        send({type:'reply',requestId,grants,epoch,specialists:[person]});
      });
      send({type:'hello',replyHost,knowledgeAccess:capability});
      send({type:'sessions',sessions:[{id:1,secretary:true,status:'idle',harness:'claude'}]});
    });
    const button = name => page.getByRole('button',{name,exact:true});
    const access = page.getByRole('button',{name:/Разрешения специалистов/});
    const open = async () => {
      await page.goto('http://localhost:38971/');
      await button('Список сессий').tap();
      await button('Профиль').tap();
      await page.getByRole('switch',{name:'Быстрый режим'}).waitFor();
    };
    await open();
    assert.equal(await access.count(),0);
    capability = true;
    replyHost = undefined;
    await open();
    assert.equal(await access.count(),0);
    replyHost = 'alpha';
    await open();
    await access.tap();
    await page.getByText('Только точные вопросы').waitFor();
    await page.getByText(question,{exact:true}).waitFor();
    assert.deepEqual(commands,[{type:'knowledgeList',replyHost}]);
    await button('Выдать разрешение').tap();
    await page.getByPlaceholder('training').fill('bad key');
    await page.locator('textarea').fill('Тренировка\n План тренировки ');
    await button('Разрешить публикацию').tap();
    await page.getByRole('alert').waitFor();
    assert.equal(commands.length,1);
    await page.getByPlaceholder('training').fill('training');
    await page.getByLabel(/Часовой пояс/).fill('Asia/Krasnoyarsk');
    await button('Разрешить публикацию').tap();
    const card = page.locator('section').filter({hasText:'training'});
    await page.getByText(/Разрешение выдано/).waitFor();
    await card.locator('summary').tap();
    await card.getByText(/Опубликуй через knowledge_publish/).waitFor();
    assert.deepEqual(commands.at(-1),{type:'knowledgeGrant',replyHost,epoch:12,id:2,key:'training',zone:'Asia/Krasnoyarsk',labels:['Тренировка','План тренировки']});
    await open();
    await access.tap();
    await card.waitFor();
    await card.getByText('Отозвать разрешение').tap();
    await button('Отмена').tap();
    assert.equal(commands.at(-1).type,'knowledgeList');
    fail = true;
    await card.getByText('Отозвать разрешение').tap();
    await button('Да, отозвать').tap();
    await page.getByText('Версия изменилась').waitFor();
    fail = false;
    grants[1].revision = 7;
    grants[1].zone = 'Unknown/Zone';
    grants[1].expires = Date.now()+60000;
    await button('Обновить').tap();
    await card.getByText(/GMT/).waitFor();
    await card.getByRole('heading',{name:/№2/}).waitFor();
    await card.getByText('Отозвать разрешение').tap();
    await card.getByText(/Отозвать разрешение для .*№2/).waitFor();
    await button('Да, отозвать').tap();
    await card.waitFor({state:'detached'});
    await page.getByText('Разрешение отозвано.').waitFor();
    assert.deepEqual(commands.at(-1),{type:'knowledgeRevoke',replyHost,id:2,key:'training',revision:7});
    await button('Выдать разрешение').tap();
    await page.getByPlaceholder('training').fill('training');
    await page.locator('textarea').fill('Тренировка');
    await button('Разрешить публикацию').tap();
    await card.waitFor();
    assert.equal(commands.at(-1).epoch,13);
    grants = [];
    await socket.close();
    await page.getByText('Разрешений пока нет.').waitFor();
    assert.equal(await page.getByText(question,{exact:true}).count(),0);
    assert(commands.every(cmd => cmd.replyHost === 'alpha'));
    replyHost = 'beta';
    await open();
    await access.tap();
    await page.getByText('Разрешений пока нет.').waitFor();
    assert.deepEqual(commands.at(-1),{type:'knowledgeList',replyHost});
    assert.deepEqual(errors,[]);
  } finally { await browser.close(); }
});
