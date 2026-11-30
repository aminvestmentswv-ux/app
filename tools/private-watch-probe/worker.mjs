import pg from 'pg';
import {handler} from './probe.mjs';
// Replaced with exact future UTC minute by reviewed deployment driver.
const minute=0; /* PROBE_MINUTE */
export default handler(env=>{
 const connectionString=env.HYPERDRIVE?.connectionString;
 if(typeof connectionString!=='string'||!connectionString.startsWith('postgres'))throw Error('hyperdrive binding unavailable');
 return new pg.Client({
  connectionString,
  // Worker to Hyperdrive is a local binding. Hyperdrive owns the verified TLS
  // connection to Supabase; direct workerd STARTTLS is not used.
  ssl:false,
  connectionTimeoutMillis:8000,query_timeout:8000,
  application_name:'am-watch-private-readiness'
 });
},minute,message=>console.log(message));
