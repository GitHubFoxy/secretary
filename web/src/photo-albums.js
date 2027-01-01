import { fileUrl } from './attachment.js';

function seriesPhoto(row) {
  return row.kind === 'agent' && row.albumId && !row.progress &&
    row.files?.length === 1 && row.files[0].type?.startsWith('image/');
}

// The Host scopes albumId to one turn. Tool journals may sit between its sends.
// Keep the original history intact for pagination, receipts and reconnects.
export function groupAlbums(messages) {
  const rows = [];
  let first;
  for (const row of messages) {
    if (!seriesPhoto(row)) {
      if (row.kind !== 'steps') first = undefined;
      rows.push(row);
      continue;
    }
    const start = rows[first];
    if (!start || start.albumId !== row.albumId || start.sessionId !== row.sessionId) {
      first = rows.length;
      rows.push(row);
      continue;
    }
    if (!start.albumItems) {
      rows[first] = {...start, text:'', albumItems:[start]};
    }
    rows[first].albumItems.push(row);
  }
  return rows;
}

function photo(image) {
  const original = image.file || image.id && !image.url && !image.data ? image : image.original;
  const name = original?.name || image.name;
  const thumb = image.url || (image.data && 'data:' + image.type + ';base64,' + image.data);
  return {original, src:original?.id ? fileUrl(original) : thumb, thumb, name, alt:name || 'Фото', caption:image.caption};
}

export function seriesPhotos(items) {
  return items.map(({files,text,cursor,seenAt}) => ({...photo(files[0]), caption:text, cursor, seenAt}));
}

export function albumAttachments(items) {
  const attachments = [], documents = [];
  for (const item of items) {
    if (item.video || /^(image|video|audio)\//.test(item.type)) attachments.push(item);
    else documents.push(item);
  }
  const result = [];
  for (let i=0; i<attachments.length;) {
    const start = i;
    while (i<attachments.length && !attachments[i].video && attachments[i].type?.startsWith('image/')) i++;
    if (i-start > 1) result.push({photos:attachments.slice(start,i).map(photo)});
    else {
      result.push(attachments[start]);
      i = start+1;
    }
  }
  return result.concat(documents);
}

// Delivery sends previews separately. Only the originals include documents
// in selection order. Local drafts and older clients may have no originalId.
export function ownerAttachments(images) {
  const originals = images.filter(item => item.file);
  const photos = originals.filter(item => item.type.startsWith('image/'));
  const videos = originals.filter(item => item.type.startsWith('video/'));
  const explicit = images.some(item => item.originalId);
  const previews = new Map();
  const visible = images.filter(item => !item.video || item.video === true || item.video.time === 0);
  const items = visible.filter(image => {
    if (image.file) return true;
    const original = image.originalId ? originals.find(file => file.id === image.originalId)
      : explicit ? undefined : (image.video ? videos : photos).shift();
    if (!original) return true;
    previews.set(original, image);
    return false;
  });
  return albumAttachments(items.flatMap(item => {
    const preview = previews.get(item);
    if (preview) return [{...preview, original:item}];
    return item.file && item.type.startsWith('video/') ? [] : [item];
  }));
}
