const { EventEmitter } = require('events');

// Общая шина событий: джобы обновляются — всем SSE-клиентам сразу приходит новое состояние.
const bus = new EventEmitter();
bus.setMaxListeners(200);

module.exports = bus;
