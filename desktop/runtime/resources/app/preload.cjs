
const {contextBridge,ipcRenderer}=require('electron')
const call=channel=>async arg=>{
 const r=await ipcRenderer.invoke(channel,arg)
 if(!r.ok)throw Error(r.error)
 return r.data
}
contextBridge.exposeInMainWorld('desktop',{research:call('research'),health:call('health'),list:call('list'),plan:call('plan'),start:call('start'),folder:call('folder'),fab:call('fab'),open:call('open'),exportDiagnostics:call('exportDiagnostics'),feedback:call('feedback'),listen:fn=>ipcRenderer.on('update',(_e,data)=>fn(data))})

