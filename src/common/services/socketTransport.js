const {Server}=require('socket.io');
function createSocketTransport(httpServer){
 return new Server(httpServer,{cors:{origin:'*',methods:['GET','POST']},pingInterval:10000,pingTimeout:10000});
}
module.exports={createSocketTransport};
