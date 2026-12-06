'use strict';
// Trusted compatibility shim only. The kernel—not this hook—denies app IP sockets.
const net=require('node:net');
const path=require('node:path');
const port=Number(process.env.PORT);
const socket=path.join(process.env.TMPDIR,'app.sock');
const listen=net.Server.prototype.listen;
const address=net.Server.prototype.address;
const reset=new WeakSet();
Object.defineProperty(net.Server.prototype,'listen',{value:function(...args){
 const last=args.at(-1), callback=typeof last==='function'?last:undefined;
 if(callback)args.pop();
 const first=args[0];
 let requested,host;
 if(first&&typeof first==='object'&&!Array.isArray(first)){
  if(Object.keys(first).some(k=>!['port','host','backlog','exclusive','ipv6Only'].includes(k)))throw Error('Unsupported app listener option');
  requested=first.port;host=first.host;
 }else{
  if(args.length>3||args.slice(1).some(v=>v!==undefined&&typeof v!=='number'&&typeof v!=='string'))throw Error('Unsupported app listener arguments');
  requested=first;host=typeof args[1]==='string'?args[1]:undefined;
 }
 if(!['number','string'].includes(typeof requested)||String(requested)!==String(port)||(host!==undefined&&![process.env.HOST,'localhost'].includes(host))||
    reset.has(this))throw Error('Only the broker-selected loopback app listener is supported');
 reset.add(this);
 return listen.call(this,{path:socket,exclusive:true},...(callback?[callback]:[]));
},configurable:false,writable:false});
Object.defineProperty(net.Server.prototype,'address',{value:function(){
 const value=address.call(this);
 return value===socket?{address:'127.0.0.1',family:'IPv4',port}:value;
},configurable:false,writable:false});
