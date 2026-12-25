const { EventEmitter } = require('node:events');

class TrackingBus extends EventEmitter {
  emitOrderEvent(orderId, eventName, payload) {
    this.emit(`order:${orderId}`, { event: eventName, data: payload });
  }

  subscribeOrder(orderId, handler) {
    const channel = `order:${orderId}`;
    this.on(channel, handler);
    return () => this.off(channel, handler);
  }
}

const trackingBus = new TrackingBus();
trackingBus.setMaxListeners(0);

module.exports = { trackingBus };
