import { expect, test } from 'bun:test';
import { albumAttachments, ownerAttachments, groupAlbums, seriesPhotos } from './photo-albums.js';
import { cleanMessages } from './clean-feed.js';
import { receiveMessage } from './history.js';

const file = id => ({id, file:true, type:'image/png', name:id+'.png'});
const sends = Array.from({length:6}, (_, i) => ({
  kind:'agent', key:'1:'+i, cursor:i+1, sessionId:1, albumId:'screens', cleanVisible:true,
  files:[file(String(i))], text:'Снимок '+i,
}));

test('повтор доставки и загрузка истории дают один альбом в обоих режимах',()=>{
  const live = [...sends].reverse().concat(sends).reduce(receiveMessage,[]);
  for (const history of [live, JSON.parse(JSON.stringify(sends))]) {
    for (const messages of [history, cleanMessages(history,[],[],1)]) {
      const rows = groupAlbums(messages);
      expect(rows).toHaveLength(1);
      const photos = seriesPhotos(rows[0].albumItems);
      expect(photos.map(p=>p.caption)).toEqual(sends.map(m=>m.text));
      expect(photos.map(p=>p.cursor)).toEqual([1,2,3,4,5,6]);
      expect(photos[4].src).toBe('/files/4/4.png');
      expect(messages[0].text).toBe('Снимок 0');
    }
  }
});

test('серия ограничена чатом, идентификатором и непрерывной отправкой',()=>{
  const [a,b] = sends;
  for (const patch of [{albumId:undefined},{albumId:'other'},{sessionId:2},{kind:'user'}]) {
    expect(groupAlbums([a,{...b,...patch}])).toHaveLength(2);
  }
  expect(groupAlbums(sends.map(m=>({...m,albumId:undefined})))).toHaveLength(6);
  expect(groupAlbums([a,{kind:'agent',text:'другой ответ'},b])).toHaveLength(3);
  const steps = {kind:'steps',key:'log'};
  const rows = groupAlbums([a,steps,b]);
  expect(rows[1]).toBe(steps);
  expect(rows[0].albumItems).toEqual([a,b]);
});

test('документы идут за медиа, видео и аудио разделяют серии фото',()=>{
  const one = file('one');
  const doc = {...file('first'),type:'application/pdf'};
  const note = {...file('second'),type:'text/plain'};
  const video = {type:'image/jpeg',video:{time:0}};
  const audio = {...file('sound'),type:'audio/mpeg'};
  const preview = {type:'image/jpeg',url:'blob:thumb',original:file('original')};
  const source = Object.freeze([one,doc,preview,video,one,note,audio,one]);
  const [album,...rest] = albumAttachments(source);
  expect(album.photos[1]).toMatchObject({thumb:'blob:thumb',src:'/files/original/original.png'});
  expect(rest).toEqual([video,one,audio,one,doc,note]);
  for (const n of [2,3,6,24]) {
    const files = Array.from({length:n},(_,i)=>({...file(String(i)),caption:String(i)}));
    const [album] = albumAttachments(files);
    expect(album.photos.map(p=>p.caption)).toEqual(files.map(f=>f.caption));
  }
});

test('фото владельца сохраняют порядок и сохраняют оригинал для скачивания',()=>{
  const a = file('a'), b = file('b'), doc = {...file('doc'),type:'application/pdf'};
  expect(ownerAttachments([a,doc,b])[1]).toBe(doc);
  const thumb = id => ({type:'image/png',url:'blob:'+id,originalId:id});
  const [album] = ownerAttachments([thumb('b'),thumb('a'),a,b]);
  expect(album.photos.map(p=>p.original)).toEqual([a,b]);
  expect(album.photos.map(p=>p.thumb)).toEqual(['blob:a','blob:b']);
  expect(album.photos.map(p=>p.src)).toEqual(['/files/a/a.png','/files/b/b.png']);
});

test('документ идёт после фото и видео после загрузки превью и восстановления истории',()=>{
  const photo = file('01'), doc = {...file('note'),type:'text/plain',name:'note.txt'};
  const video = {...file('clip'),type:'video/mp4'};
  const thumb = {type:'image/jpeg',originalId:photo.id};
  const poster = {type:'image/jpeg',originalId:video.id,video:{time:0}};
  const frames = [thumb,poster,{...poster,video:{time:1}}];
  for (const files of [[photo,doc,video],[video,doc,photo],[doc,photo,video]]) {
    const message = {images:frames,files};
    for (const m of [message,JSON.parse(JSON.stringify(message))]) {
      const items = ownerAttachments([...m.images,...m.files]);
      expect(items.map(item=>item.original ?? item)).toEqual([...files.filter(f=>f !== doc),doc]);
      expect(items.find(item=>item.original?.id === video.id).video.time).toBe(0);
    }
  }
});

test('в старой истории без originalId постер занимает место видео перед документом',()=>{
  const photo = file('01'), doc = {...file('note'),type:'text/plain'};
  const video = {...file('clip'),type:'video/mp4'};
  const thumb = {type:'image/jpeg'}, poster = {...thumb,video:{time:0}};
  const items = ownerAttachments([thumb,poster,photo,doc,video]);
  expect(items).toEqual([{...thumb,original:photo},{...poster,original:video},doc]);
});

test('01, документ, 04, 05 образуют одну сетку перед документом в обеих лентах и после reload',()=>{
  const photos = ['01','04','05'].map(file);
  const doc = {...file('note'),type:'text/plain',name:'note.txt'};
  const files = [photos[0],doc,...photos.slice(1)];
  const images = photos.map(f=>({type:'image/jpeg',originalId:f.id,caption:f.name}));
  const message = {kind:'user',cleanVisible:true,cursor:1,files,images,text:'Host mixed4'};
  const saved = JSON.stringify(message);
  for (const row of [message,JSON.parse(saved)]) {
    const [clean] = cleanMessages([row],[],[],1);
    for (const input of [[...row.images,...row.files],clean.images]) {
      const items = ownerAttachments(input);
      expect(items).toHaveLength(2);
      expect(items[0].photos.map(p=>p.original)).toEqual(photos);
      expect(items[0].photos.map(p=>p.caption)).toEqual(photos.map(f=>f.name));
      expect(items[1]).toEqual(doc);
    }
    expect(JSON.stringify(row)).toBe(saved);
  }
});
