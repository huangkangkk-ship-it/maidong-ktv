const canvas=document.querySelector("#game"),ctx=canvas.getContext("2d");
const COLS=13,ROWS=11,CELL=60,STEP=145,FUSE=2050,FLAME=520,DIRS=[[1,0],[-1,0],[0,1],[0,-1]];
const COLORS=["#48b8ff","#ff687d","#ffc45c","#b58cff","#65d99b","#ff91d4"];
const NAMES=["你","猎手","封锁者","陷阱师","追击者","游击手"];
let grid,players,bombs,flames,items,elapsed,last,acc,ended,started=false,keys={},spaceLatch=false,matchTime=180000;
const id=(x,y)=>y*COLS+x,inside=(x,y)=>x>=0&&y>=0&&x<COLS&&y<ROWS;
function makeMap(){grid=Array.from({length:ROWS},(_,y)=>Array.from({length:COLS},(_,x)=>x===0||y===0||x===COLS-1||y===ROWS-1||((x%2===0)&&(y%2===0))?1:0));
  // 固定障碍留出横纵通路，木箱随机但避开出生点周围
  const safe=[[1,1],[11,9],[11,1],[1,9],[6,1],[6,9]];
  for(let y=1;y<ROWS-1;y++)for(let x=1;x<COLS-1;x++){if(grid[y][x])continue;const near=safe.some(([sx,sy])=>Math.abs(sx-x)+Math.abs(sy-y)<2);if(!near&&Math.random()<.29)grid[y][x]=2;}
}
function reset(){makeMap();const sp=[[1,1],[11,9],[11,1],[1,9],[6,1],[6,9]];players=sp.map(([x,y],i)=>({id:i,x,y,alive:true,color:COLORS[i],name:NAMES[i],cool:0,bombs:1,range:2,dir:[0,1],brain:{path:[],replan:0,lastTarget:null}}));bombs=[];flames=[];items=[];elapsed=0;acc=0;last=performance.now();ended=false;document.querySelector("#overlay").classList.add("hidden");document.querySelector("#round-state").textContent="战斗中";document.querySelector("#message").textContent="注意观察机器人走位，别被逼进死角！";requestAnimationFrame(loop);}
function blocked(x,y){return !inside(x,y)||grid[y][x]===1||grid[y][x]===2||bombs.some(b=>b.x===x&&b.y===y);}
function bombAt(x,y){return bombs.find(b=>b.x===x&&b.y===y);}
function blastCells(b){const out=[[b.x,b.y]];for(const [dx,dy] of DIRS)for(let n=1;n<=b.range;n++){const x=b.x+dx*n,y=b.y+dy*n;if(!inside(x,y)||grid[y][x]===1)break;out.push([x,y]);if(grid[y][x]===2)break;}return out;}
function dangerAt(x,y,from=0,to=Infinity,extra=null){for(const b of [...bombs,...(extra?[extra]:[])]){const when=b.fuse;if(when<from||when>to)continue;if(blastCells(b).some(([a,c])=>a===x&&c===y))return true;}for(const f of flames)if(f.left>0&&f.cells.some(([a,c])=>a===x&&c===y))return true;return false;}
function walkable(x,y){return inside(x,y)&&grid[y][x]===0&&!bombAt(x,y);}
function bfs(start,goalFn,opts={}){const q=[{x:start.x,y:start.y,path:[]}],seen=new Set([id(start.x,start.y)]);let found=null;while(q.length){const cur=q.shift();if(goalFn(cur.x,cur.y)){found=cur;break;}if(cur.path.length>=opts.depth??14)continue;for(const [dx,dy] of DIRS){const x=cur.x+dx,y=cur.y+dy,k=id(x,y);if(seen.has(k)||!walkable(x,y))continue;const t=(cur.path.length+1)*STEP;if(opts.safe&&dangerAt(x,y,0,t+STEP))continue;seen.add(k);q.push({x,y,path:[...cur.path,[dx,dy]]});}}return found;}
function visibleTargets(p){return players.filter(o=>o.alive&&o.id!==p.id).map(o=>({p:o,d:Math.abs(o.x-p.x)+Math.abs(o.y-p.y)})).sort((a,b)=>a.d-b.d);}
function lineThreat(p,target){const dx=target.x-p.x,dy=target.y-p.y;if(dx!==0&&dy!==0)return false;if(Math.abs(dx)+Math.abs(dy)>p.range)return false;const sx=Math.sign(dx),sy=Math.sign(dy);for(let n=1;n<Math.abs(dx||dy);n++)if(grid[p.y+sy*n]?.[p.x+sx*n]!==0)return false;return true;}
function escapeAfterBomb(p){const fake={x:p.x,y:p.y,range:p.range,fuse:0};const cells=blastCells(fake);const q=[{x:p.x,y:p.y,d:0}],seen=new Set([id(p.x,p.y)]);while(q.length){const c=q.shift();if(c.d>0&&!cells.some(([x,y])=>x===c.x&&y===c.y))return true;if(c.d>=8)continue;for(const [dx,dy] of DIRS){const x=c.x+dx,y=c.y+dy,k=id(x,y);if(!walkable(x,y)||seen.has(k))continue;seen.add(k);q.push({x,y,d:c.d+1});}}return false;}
function plant(p){if(bombAt(p.x,p.y)||bombs.filter(b=>b.owner===p.id).length>=p.bombs)return false;const b={x:p.x,y:p.y,range:p.range,fuse:FUSE,owner:p.id};bombs.push(b);return true;}
function botThink(p,dt){p.brain.replan-=dt;if(p.brain.replan>0&&p.brain.path.length)return p.brain.path[0];p.brain.replan=170+Math.random()*100;
  const targets=visibleTargets(p);if(!targets.length)return null;const target=targets[0].p;
  // 先计算当前及未来爆炸风险；处于危险格时优先寻找安全出口
  if(dangerAt(p.x,p.y,0,STEP*8)){const safe=bfs(p,(x,y)=>!dangerAt(x,y,0,STEP*9),{safe:true,depth:10});if(safe?.path.length){p.brain.path=safe.path.slice(1);return safe.path[0];}}
  // 进攻：可直接命中，或目标在近距离且放泡后有逃生路线
  if(lineThreat(p,target)&&!bombAt(p.x,p.y)&&escapeAfterBomb(p)){plant(p);p.brain.path=[];return null;}
  const close=targets.find(t=>t.d<=3);if(close&&escapeAfterBomb(p)&&Math.random()<.48){plant(p);p.brain.path=[];return null;}
  // 计算对手周围可封锁格，机器人优先占据目标的退路一侧
  const goals=[];for(const [dx,dy] of DIRS){const x=target.x+dx,y=target.y+dy;if(walkable(x,y)&&!dangerAt(x,y,0,STEP*6))goals.push({x,y});}
  let route=null;for(const g of goals){const r=bfs(p,(x,y)=>x===g.x&&y===g.y,{safe:true,depth:18});if(r&&(!route||r.path.length<route.path.length))route=r;}
  if(!route)route=bfs(p,(x,y)=>Math.abs(x-target.x)+Math.abs(y-target.y)<=1,{safe:true,depth:18});
  if(route?.path.length){p.brain.path=route.path.slice(1);return route.path[0];}
  // 找不到攻击路线时先撤到更安全、开阔的格子
  const retreat=bfs(p,(x,y)=>!dangerAt(x,y,0,STEP*8)&&DIRS.filter(([dx,dy])=>walkable(x+dx,y+dy)).length>=2,{safe:true,depth:10});
  if(retreat?.path.length){p.brain.path=retreat.path.slice(1);return retreat.path[0];}
  return null;
}
function move(p,dir){if(!dir||!p.alive||p.cool>0)return;const [dx,dy]=dir,x=p.x+dx,y=p.y+dy;if(!walkable(x,y))return;p.x=x;p.y=y;p.dir=dir;p.cool=STEP;}
function update(dt){elapsed+=dt;for(const p of players){if(!p.alive)continue;p.cool=Math.max(0,p.cool-dt);}
  const human=players[0];if(human.alive){let d=null;if(keys.ArrowUp||keys.w)d=[0,-1];else if(keys.ArrowDown||keys.s)d=[0,1];else if(keys.ArrowLeft||keys.a)d=[-1,0];else if(keys.ArrowRight||keys.d)d=[1,0];if(d)move(human,d);if(keys.Space&&!spaceLatch){plant(human);spaceLatch=true;}if(!keys.Space)spaceLatch=false;}
  for(let i=1;i<players.length;i++){const p=players[i];if(!p.alive)continue;const d=botThink(p,dt);move(p,d);}
  for(const b of bombs)b.fuse-=dt;const exploding=bombs.filter(b=>b.fuse<=0);if(exploding.length){for(const b of exploding){const cells=blastCells(b);flames.push({cells,left:FLAME});for(const [x,y] of cells)if(grid[y][x]===2){grid[y][x]=0;if(Math.random()<.18)items.push({x,y});}}bombs=bombs.filter(b=>b.fuse>0); // 连锁引爆相邻水泡
    let chained=true;while(chained){chained=false;for(const b of bombs)if(flames.some(f=>f.cells.some(([x,y])=>x===b.x&&y===b.y))){b.fuse=0;chained=true;}}}
  for(const f of flames)f.left-=dt;flames=flames.filter(f=>f.left>0);
  for(const p of players)if(p.alive&&(dangerAt(p.x,p.y,0,0)||flames.some(f=>f.cells.some(([x,y])=>x===p.x&&y===p.y))))p.alive=false;
  for(const p of players)if(p.alive){const it=items.findIndex(i=>i.x===p.x&&i.y===p.y);if(it>=0){p.range=Math.min(5,p.range+1);items.splice(it,1);}}
  const alive=players.filter(p=>p.alive).length;document.querySelector("#alive").textContent=alive;
  if(alive<=1||elapsed>=matchTime){ended=true;document.querySelector("#round-state").textContent="本局结束";const winner=players.find(p=>p.alive);document.querySelector("#message").textContent=winner?(winner.id===0?"你赢了！":"胜者："+winner.name):"平局";document.querySelector("#overlay").classList.remove("hidden");document.querySelector(".dialog h2").textContent=winner?(winner.id===0?"恭喜获胜！":winner.name+" 获胜"):"本局结束";document.querySelector(".dialog p").textContent="点击下方按钮再来一局。";document.querySelector("#start").textContent="再来一局";}
  document.querySelector("#clock").textContent=fmt(Math.max(0,matchTime-elapsed));
}
function fmt(ms){const s=Math.ceil(ms/1000);return String(Math.floor(s/60)).padStart(2,"0")+":"+String(s%60).padStart(2,"0");}
function draw(){ctx.clearRect(0,0,canvas.width,canvas.height);ctx.fillStyle="#17354a";ctx.fillRect(0,0,780,660);
  for(let y=0;y<ROWS;y++)for(let x=0;x<COLS;x++){const px=x*CELL,py=y*CELL;ctx.fillStyle=(x+y)%2?"#21465a":"#1d4054";ctx.fillRect(px,py,CELL-1,CELL-1);if(grid[y][x]===1){ctx.fillStyle="#637c8c";ctx.fillRect(px+4,py+4,CELL-8,CELL-8);ctx.fillStyle="#7893a2";ctx.fillRect(px+8,py+8,CELL-16,8);}else if(grid[y][x]===2){ctx.fillStyle="#a66d42";ctx.fillRect(px+5,py+5,CELL-10,CELL-10);ctx.strokeStyle="#d69a63";ctx.lineWidth=3;ctx.strokeRect(px+10,py+10,CELL-20,CELL-20);ctx.beginPath();ctx.moveTo(px+12,py+12);ctx.lineTo(px+CELL-12,py+CELL-12);ctx.moveTo(px+CELL-12,py+12);ctx.lineTo(px+12,py+CELL-12);ctx.stroke();}}
  for(const it of items){ctx.fillStyle="#f8d65e";ctx.beginPath();ctx.arc(it.x*CELL+30,it.y*CELL+30,10,0,Math.PI*2);ctx.fill();}
  for(const b of bombs){ctx.fillStyle="#101923";ctx.beginPath();ctx.arc(b.x*CELL+30,b.y*CELL+33,17,0,Math.PI*2);ctx.fill();ctx.fillStyle="#ffcf63";ctx.fillRect(b.x*CELL+27,b.y*CELL+9,7,8);ctx.fillStyle="#fff";ctx.font="bold 12px sans-serif";ctx.textAlign="center";ctx.fillText((Math.ceil(b.fuse/1000*10)/10).toFixed(1),b.x*CELL+30,b.y*CELL+38);}
  for(const f of flames){ctx.globalAlpha=Math.min(1,f.left/FLAME+.2);for(const [x,y] of f.cells){ctx.fillStyle="#ff8b3d";ctx.fillRect(x*CELL+5,y*CELL+5,CELL-10,CELL-10);ctx.fillStyle="#ffe17a";ctx.fillRect(x*CELL+17,y*CELL+17,CELL-34,CELL-34);}ctx.globalAlpha=1;}
  for(const p of players)if(p.alive){const cx=p.x*CELL+30,cy=p.y*CELL+30;ctx.fillStyle="#0008";ctx.beginPath();ctx.ellipse(cx,cy+19,17,7,0,0,Math.PI*2);ctx.fill();ctx.fillStyle=p.color;ctx.beginPath();ctx.arc(cx,cy,19,0,Math.PI*2);ctx.fill();ctx.fillStyle="#f7fbff";ctx.beginPath();ctx.arc(cx-6,cy-3,3,0,Math.PI*2);ctx.arc(cx+6,cy-3,3,0,Math.PI*2);ctx.fill();ctx.fillStyle="#122334";ctx.fillRect(cx-5,cy+7,10,3);ctx.font="11px sans-serif";ctx.textAlign="center";ctx.fillStyle="#f2f7ff";ctx.fillText(p.name,cx,cy-25);if(p.id===0){ctx.strokeStyle="#fff";ctx.lineWidth=2;ctx.beginPath();ctx.arc(cx,cy,23,0,Math.PI*2);ctx.stroke();}}}
function loop(now){if(ended)return;const dt=Math.min(40,now-last);last=now;update(dt);draw();requestAnimationFrame(loop);}
document.querySelector("#start").addEventListener("click",()=>{started=true;reset();});
window.addEventListener("keydown",e=>{const k=e.key.length===1?e.key.toLowerCase():e.key;if(["ArrowUp","ArrowDown","ArrowLeft","ArrowRight"," "].includes(e.key))e.preventDefault();keys[k===" "?"Space":k]=true;});
window.addEventListener("keyup",e=>{const k=e.key.length===1?e.key.toLowerCase():e.key;keys[k===" "?"Space":k]=false;});
document.querySelector("#overlay").classList.remove("hidden");draw();