import { io } from "socket.io-client";

// One browser-wide Socket.IO connection is owned by App. Feature modules only
// subscribe to events and must never connect or disconnect this shared socket.
export const campaignSocket = io({ autoConnect: false });
