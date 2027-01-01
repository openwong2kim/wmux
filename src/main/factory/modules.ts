// The factory's main-process modules, imported once by main/index.ts. Each
// file registers itself with registerFactoryRpcModule (./factoryHost.ts) at
// import time; a factory RPC method none of them registers answers
// not_implemented. Modules start in registration order, which is the order
// of first import. main/index.ts reaches some of them (the work items, the
// skills, the routines and others) before this file, so only the order of
// those it does not is set here: the fact log and the bot runtime start
// before the trigger engine (which factoryWiring imports, so it registers
// just before it). The wiring module's register points every module's ports
// at the running instances, and every register runs before any start. The
// secret store starts first wherever it is imported (`first` in its registration), so its
// values are redacted from everything the others write.
import '../pipe/handlers/botSecret.rpc';
import '../pipe/handlers/connector.rpc';
import '../pipe/handlers/fact.rpc';
import '../pipe/handlers/bot.rpc';
import '../pipe/handlers/access.rpc';
import './factoryWiring';
import './triggerEngine';
import './wakeTaintModule';
import '../pipe/handlers/room.rpc';
import '../pipe/handlers/group.rpc';
import '../pipe/handlers/folder.rpc';
import '../pipe/handlers/handoff.rpc';
import './roles';
import './mergeLaneHost';
import './actHost';
import './approvalsModule';
import '../pipe/handlers/skill.rpc';
import '../pipe/handlers/routine.rpc';
import '../pipe/handlers/workerResume.rpc';
import '../pipe/handlers/workerMessage.rpc';
import '../pipe/handlers/handSend.rpc';
import './botWorkflowModule';
import './botWorkItemsModule';
import './botActivityModule';
import './botWebReadModule';
import './taskAsksModule';
import '../pipe/handlers/memory.rpc';
import '../pipe/handlers/workFolder.rpc';
import './folderChangeModule';
import '../pipe/handlers/look.rpc';
import './inboxMarks';
import './botCommandModule';
