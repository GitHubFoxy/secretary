import { Database } from 'bun:sqlite';
import { secretaryFolder } from '../server/config';
import { grantKnowledge, revokeKnowledge } from '../server/knowledge';

const [command, specialist, key, zone, ...questions] = Bun.argv.slice(2);
const db = new Database(secretaryFolder+'/secretary.sqlite',{readwrite:true,create:false});
if (command==='grant' && zone && questions.length) {
  const revision = grantKnowledge(db,Number(specialist),key,zone,questions);
  console.log('Доступ открыт. Текущая версия',revision);
} else if (command==='revoke' && key) {
  console.log('Отозвано разрешений',revokeKnowledge(db,Number(specialist),key));
} else if (command==='list') {
  console.table(db.query('SELECT specialist,key,zone,questions,revision FROM knowledge_grants WHERE questions IS NOT NULL').all());
} else throw Error('list | grant ID KEY ZONE QUESTION ... | revoke ID KEY');
