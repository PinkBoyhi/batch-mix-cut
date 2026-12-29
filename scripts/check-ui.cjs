const {app,BrowserWindow,ipcMain}=require('electron');
const assert=require('node:assert/strict');
const fs=require('fs'); const os=require('os');const path=require('path');
const tmp=fs.mkdtempSync(path.join(os.tmpdir(),'batchmix-ui-audit-'));app.setPath('userData',tmp);
const root=path.resolve(__dirname, '..');
const bundle=fs.readdirSync(root+'/dist/assets').find(x=>x.endsWith('.js'));
const bootstrap=`
window.audit={ledgerCalls:0,ledgerResolved:0,jobListener:null};
const a={id:'a',name:'a.mp4',path:'/audit/a.mp4',kind:'video',durationSeconds:1};
const cfg={projectDir:'/audit',outputDir:'/audit',combinationAlgorithmVersion:5,qualityCheck:true,slots:[{name:'A',assets:[a],sortOrder:0}],bgmAssets:[],bgmRange:{fadeInSeconds:0,fadeOutSeconds:0},bgmTracks:[],maxCombinations:1,outputNamePattern:'成品',exportMode:'video',sourceVolume:1,bgmVolume:1,videoProfile:{codec:'h264',audioCodec:'aac',preset:'veryfast',crf:20,canvasMode:'original',frameRate:30},exportTarget:'cloud',draftSlots:[]};
const combo={id:'mix_0001',index:0,slotAssets:{A:a},targetVideoPath:'/audit/videos/成品_001.mp4',targetDraftPath:'/audit/drafts/1'};
window.batchMix={
selectDirectory:async()=>'/audit',createManualProject:async()=>({config:cfg,combinations:[combo],warnings:[]}),
listUploadTasks:async()=>[],saveUploadTask:async(_task,_account,input)=>audit.saved={...input,id:'queue',updatedAt:new Date().toISOString()},
restoreUploadTask:async()=>audit.saved,releaseUploadTask:async()=>{},removeUploadTask:async()=>{},
getJob:async(taskId)=>{window.audit.taskId=taskId;return ({id:'audit-job',status:'completed',total:1,completed:1,failed:0,message:'AUDIT_COMPLETE',failures:[]})},
onJobUpdate:(cb)=>{window.audit.jobListener=cb;return ()=>{}},onCloudProgress:(cb)=>{audit.progress=cb;return ()=>{}},onUpdateStatus:()=>()=>{},
reportCloudWait:async(_,message)=>{audit.wait=message},
onCloudSettingsUpdate:()=>()=>{},
getRemoteMixSettings:async()=>({serverUrl:'http://127.0.0.1',hasToken:false}),
getUpdateStatus:async()=>({status:'idle',currentVersion:'audit',message:'audit'}),
getCloudSettings:async()=>({baseUrl:'',hasApiToken:false,accountKey:'test',accountName:'audit',hasUploadToken:true}),
logoutCloudAccount:async()=>({baseUrl:'',hasApiToken:false,accountKey:'',accountName:'',hasUploadToken:false}),
getCloudPublishProfiles:async()=>['missing','ready'].map(id=>({id,name:id,videoType:0,oneLevelTypeId:'1',twoLevelTypeId:'2',
  labelIds:id==='ready'?'3':'',videoRight:0,syncEnabled:true,rotation:'none',publishMode:'single',nameMode:'custom',customName:'回归',namePrefix:''})),
getCloudUploadLedger:async()=>{window.audit.ledgerCalls++;await new Promise(r=>setTimeout(r,100));window.audit.ledgerResolved++;return [{localPath:'/audit/videos/成品_001.mp4',url:'https://example.invalid/already-uploaded.mp4',submitted:true,requestId:'existing-request'}]},
listCloudVideoTypes:async()=>[],listCloudVideoLabels:async()=>[{level:2,id:3,name:'回归'}],buildCombinations:async(config)=>{window.audit.lastConfig=config;return [combo]}
};`;
app.whenReady().then(async()=>{
const win=new BrowserWindow({show:false,webPreferences:{contextIsolation:false,nodeIntegration:false}});
try{
const bridge=new BrowserWindow({show:false,webPreferences:{contextIsolation:true,preload:path.join(root,'electron/preload.cjs')}});
try {
  ipcMain.handle('remote:resume-download',(_event,task,dir)=>[task,dir]);
  await bridge.loadURL('data:text/html,<div></div>');
  assert.deepEqual(await bridge.webContents.executeJavaScript("window.batchMix.resumeRemoteDownload('t1','/audit')"),['t1','/audit']);
  assert.ok(await bridge.webContents.executeJavaScript("['listUploadTasks','saveUploadTask','restoreUploadTask','releaseUploadTask','removeUploadTask'].every(k=>typeof window.batchMix[k]==='function')"));
} finally {
  ipcMain.removeHandler('remote:resume-download');
  bridge.destroy();
}
await win.loadURL('data:text/html;charset=utf-8,'+encodeURIComponent('<div id="root"></div><script>'+bootstrap+'</script><script type="module">'+fs.readFileSync(root+'/dist/assets/'+bundle,'utf8')+'</script>'));
const waitFor = async (expression) => {
  const deadline = Date.now() + 10_000;
  while (!(await win.webContents.executeJavaScript(expression))) {
    if (Date.now() > deadline) throw new Error(`界面验证超时：${expression}`);
    await new Promise(resolve => setTimeout(resolve, 100));
  }
};
await waitFor("Boolean(document.querySelector('button.primary-action'))");
await win.webContents.executeJavaScript(`document.querySelector('button.primary-action').click()`);
await waitFor("window.audit.ledgerResolved === 1 && document.body.innerText.includes('已提交')");
const result=await win.webContents.executeJavaScript(`(()=>{const rows=[...document.querySelectorAll('tbody tr')].map(x=>x.innerText);return {ledgerCalls:window.audit.ledgerCalls,ledgerResolved:window.audit.ledgerResolved,rows,hasCompletedMessage:document.body.innerText.includes('AUDIT_COMPLETE')}})()`);
assert.equal(result.ledgerCalls,1);assert.equal(result.ledgerResolved,1);
assert.ok(await win.webContents.executeJavaScript(`document.body.innerText.includes('退出当前账号')`), 'Cloud logout action was not rendered');
assert.ok(await win.webContents.executeJavaScript(`document.body.innerText.includes('60 FPS（更流畅，导出更慢）')`), '60 FPS export option was not rendered');
await win.webContents.executeJavaScript(`(()=>{const label=[...document.querySelectorAll('label.field')].find(x=>x.querySelector('span')?.innerText==='帧率');const select=label?.querySelector('select');if(!select)throw new Error('帧率选择框不存在');select.value='60';select.dispatchEvent(new Event('change',{bubbles:true}));})()`);
await waitFor("window.audit.lastConfig?.videoProfile?.frameRate === 60");
assert.ok(result.rows.some(row=>row.includes('已提交')), 'Upload ledger was not restored');
assert.ok(!result.rows.some(row=>row.includes('待上传')), 'Already submitted video was reset');
await win.webContents.executeJavaScript(`window.audit.jobListener({taskId:window.audit.taskId,executionTarget:'local',snapshot:{id:'running-job',status:'running',total:1,completed:0,failed:0,message:'running',failures:[]}})`);
await waitFor("document.querySelectorAll('fieldset:disabled').length === 4");
const locked=await win.webContents.executeJavaScript(`({settings:document.querySelectorAll('fieldset:disabled').length,directory:document.querySelector('button.primary-action').disabled})`);
assert.equal(locked.settings,4);assert.equal(locked.directory,true);
await win.webContents.executeJavaScript(`window.audit.jobListener({taskId:window.audit.taskId,executionTarget:'local',snapshot:{id:'audit-job',startedAt:'2026-09-06T12:00:00Z',status:'completed',total:1,completed:1,failed:0,message:'retry',failures:[]}})`);
await waitFor("window.audit.ledgerResolved === 2 && document.body.innerText.includes('已提交')");
await waitFor("document.body.innerText.includes('全部成片已提交云管家')");
console.log('界面回归通过：30/60 FPS 选择、异步上传记录恢复、已提交状态保留、运行中配置锁定、重试后恢复发布流程');
const batchChecks=`
Object.assign(audit,{sent:[],accepted:[],queried:[],sizes:[],urls:[],failed:false,expired:false});
const accept = (rows) => {
  audit.accepted.push(...rows.map(row=>row.videoName));
  return {requestId:'req-'+audit.accepted.length,errorList:[]};
};
Object.assign(window.batchMix,{
  createManualProject:async()=>({config:cfg,combinations:Array.from({length:503},(_,i)=>({...combo,id:'mix_'+i,index:i,targetVideoPath:'/audit/videos/'+i+'.mp4'})),warnings:[]}),
  getCloudUploadLedger:async()=>[],
  onCloudSettingsUpdate:(cb)=>{audit.settings=cb;return ()=>{}},
  captureCloudUploadToken:async()=>window.batchMix.getCloudSettings(),
  uploadCloudLocalVideos:async(task,dir,rows)=>{
    audit.sizes.push(rows.length);
    const partial = audit.sent.length===250 && !audit.expired;
    const uploaded=(partial?rows.slice(0,7):rows).map(row=>({...row,url:'https://example.invalid/'+row.videoName}));
    audit.sent.push(...uploaded.map(row=>row.videoName));
    if(audit.sent.length===250 && !audit.failed){
      audit.failed=true;
      return {uploaded,submissionError:'导入响应中断',submissionUnconfirmed:true};
    }
    if(partial){
      audit.expired=true;
      audit.settings({accountKey:'test',hasUploadToken:false});
      return {uploaded,submissionError:'授权已失效',requiresUploadAuthorization:true};
    }
    return {uploaded,importJob:accept(uploaded)};
  },
  importCloudVideos:async(task,dir,rows)=>{audit.urls.push(rows.length);return accept(rows)},
  queryCloudImportResult:async(id)=>{audit.queried.push(id);return {list:[]}}
});
window.confirm=()=>true;
window.selectProfile=id=>{const select=document.querySelector('.publish-profile-controls select');select.value=id;select.dispatchEvent(new Event('change',{bubbles:true}));};
window.clickControl=text=>[...document.querySelectorAll('.cloud-publish-footer button')].find(b=>b.innerText===text).click();
`;
await win.loadURL('data:text/html;charset=utf-8,'+encodeURIComponent('<div id="root"></div><script>'+bootstrap+batchChecks+'</script><script type="module">'+fs.readFileSync(root+'/dist/assets/'+bundle,'utf8')+'</script>'));
const run=code=>win.webContents.executeJavaScript(code);
await waitFor("Boolean(document.querySelector('button.primary-action'))");
await run("document.querySelector('button.primary-action').click()");
await waitFor("audit.wait?.includes('二级分类')");
await run("selectProfile('missing')");
await waitFor("audit.wait?.includes('标签')");
assert.equal(await run('audit.sent.length'),0);
await run("selectProfile('ready')");
await waitFor("document.body.innerText.includes('导入响应中断') && document.body.innerText.includes('已提交 200/503')");
await run("window.confirm=()=>false;clickControl('发布')");
assert.equal(await run("audit.urls.length"),0);
await run("window.confirm=()=>true;void 0");
await run("audit.progress({taskId:audit.taskId,stage:'completed',requestId:'req-50',message:'旧批完成'})");
await waitFor("document.body.innerText.includes('存在未确认的回执')");
await run("clickControl('发布');clickControl('发布')");
await waitFor("document.body.innerText.includes('授权已失效') && document.body.innerText.includes('已提交 250/503')");
await run("clickControl('获取上传授权')");
await waitFor("document.body.innerText.includes('上传授权验证通过')");
await run("clickControl('发布')");
await waitFor("document.body.innerText.includes('已提交 503/503')");
await run("clickControl('查询结果')");
await waitFor("audit.queried.length>0");
const batch=await run("({sent:audit.sent,accepted:audit.accepted,urls:audit.urls,sizes:audit.sizes,queried:audit.queried})");
assert.deepEqual(batch.urls,[50,7]);
assert.ok(batch.sizes.every(n=>n<=50));
assert.deepEqual(batch.sent,Array.from({length:503},(_,i)=>'回归_'+String(i+1).padStart(3,'0')));
assert.deepEqual(batch.accepted,batch.sent);
assert.equal(batch.queried.length,11);
assert.equal(new Set(batch.queried).size,11);
console.log('桌面桥接和模拟上传通过：503 条，导入响应丢失、批内授权过期、补交 50+7 条地址，11 个受理编号均可查询。');
const restoreChecks=`
window.confirm=()=>true;
window.batchMix.selectFiles=async()=>['/audit/videos/成品_001.mp4','/audit/videos/成品_002.mp4'];
window.batchMix.getCloudUploadLedger=async(dir)=>dir==='/audit'?
  [{localPath:'/audit/videos/成品_001.mp4',url:'https://example.invalid/a',submitted:true,requestId:'first'},
   {localPath:'/audit/videos/成品_002.mp4',url:'https://example.invalid/b',submitted:false}]:[];
`;
await win.loadURL('data:text/html;charset=utf-8,'+encodeURIComponent('<div id="root"></div><script>'+bootstrap+batchChecks+restoreChecks+'</script><script type="module">'+fs.readFileSync(root+'/dist/assets/'+bundle,'utf8')+'</script>'));
await waitFor("Boolean(document.querySelector('.cloud-upload-choices button')) && Boolean(document.querySelector('option[value=ready]'))");
await run("document.querySelector('.cloud-upload-choices button').click()");
await waitFor("document.body.innerText.includes('已提交 1/2')");
await run("selectProfile('ready')");
await waitFor("document.body.innerText.includes('已应用配置')");
await run("clickControl('发布')");
await waitFor("document.body.innerText.includes('已提交 2/2')");
await run("clickControl('查询结果')");
await waitFor("audit.queried.length===2");
assert.deepEqual(await run("audit.sent"),[]);
assert.deepEqual(await run("audit.urls"),[1]);
assert.deepEqual(await run("audit.accepted"),['回归_002']);
console.log('独立上传页恢复通过：重选成片目录，跳过已受理文件并复用待导入地址。');
const launchFixture=async(extra)=>win.loadURL('data:text/html;charset=utf-8,'+encodeURIComponent('<div id="root"></div><script>'+bootstrap+batchChecks+extra+'</script><script type="module">'+fs.readFileSync(root+'/dist/assets/'+bundle,'utf8')+'</script>'));
await launchFixture(`
window.batchMix.createManualProject=async()=>({config:cfg,combinations:[combo,{...combo,id:'mix_0002',index:1,targetVideoPath:'/audit/videos/成品_002.mp4'}],warnings:[]});
window.batchMix.getJob=async(taskId)=>{audit.taskId=taskId;return {id:'quality',status:'completed',total:2,completed:2,failed:0,message:'',failures:[],
  qualityReviews:[{combinationId:'mix_0001',issues:['疑似停帧 0.5 秒起']}]};};
`);
await waitFor("Boolean(document.querySelector('button.primary-action'))");
await run("document.querySelector('button.primary-action').click()");
await waitFor("audit.wait?.includes('二级分类') && Boolean(audit.saved)");
await run("selectProfile('ready')");
await waitFor("document.body.innerText.includes('已提交 1/2') && document.body.innerText.includes('1 条暂缓发布')");
assert.deepEqual(await run("audit.sent"),['回归_002']);
await run("document.querySelector('.review-toggle input').click()");
await waitFor("document.body.innerText.includes('复核完成')");
assert.deepEqual(await run("audit.sent"),['回归_002']);
await run("clickControl('发布')");
await waitFor("document.body.innerText.includes('已提交 2/2')");
assert.deepEqual(await run("audit.sent"),['回归_002','回归_001']);
console.log('质检复核通过：自动跳过存疑成片，手动放行后只补发该条。');
await launchFixture(`
window.batchMix.listUploadTasks=async()=>[{id:'queue',title:'中断任务',updatedAt:new Date().toISOString(),total:3,submitted:1,succeeded:0,uncertain:0,failed:0,held:0}];
window.batchMix.restoreUploadTask=async()=>({id:'queue',outputDir:'/audit',title:'中断任务',profile:(await window.batchMix.getCloudPublishProfiles())[1],
  requestIds:['old-id'],rows:[1,2,3].map(i=>({localPath:'/audit/videos/'+i+'.mp4',videoName:String(i),
    url:i<3?'https://example.invalid/'+i:'',submitted:i===1,requestId:i===1?'old-id':undefined}))});
`);
await waitFor("Boolean(document.querySelector('.queue-open'))");
await run("document.querySelector('.queue-open').click()");
await waitFor("document.querySelector('.task-tab-workspace.active .publish-button:enabled')?.innerText==='继续发布' && document.body.innerText.includes('已提交 1/3')");
assert.equal(await run("audit.sent.length+audit.accepted.length"),0);
await run("document.querySelector('.task-tab-workspace.active .publish-button').click()");
await waitFor("document.body.innerText.includes('已提交 3/3')");
assert.deepEqual(await run("audit.accepted"),['回归_002','回归_003']);
assert.deepEqual(await run("audit.sent"),['回归_003']);
console.log('重新打开上传任务通过：恢复配置和名单，等待确认后仅上传未完成文件。');
}catch(e){console.error(e);process.exitCode=1;}finally{win.destroy();app.exit(process.exitCode || 0);}
});
