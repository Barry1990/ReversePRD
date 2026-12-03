const database = new Promise((resolve, reject) => {
  const request = indexedDB.open("reverseprd", 1);
  request.onupgradeneeded = () => {
    const db = request.result;
    db.createObjectStore("projects", { keyPath: "id" });
    db.createObjectStore("sessions", { keyPath: "id" }).createIndex("project", "projectId");
    db.createObjectStore("events", { keyPath: "key", autoIncrement: true }).createIndex("session", "sessionId");
  };
  request.onsuccess = () => resolve(request.result);
  request.onerror = () => reject(request.error);
});

async function transaction(storeName, mode, execute) {
  const db = await database;
  return new Promise((resolve, reject) => {
    const tx = db.transaction(storeName, mode);
    const request = execute(tx.objectStore(storeName));
    tx.oncomplete = () => resolve(request.result);
    tx.onabort = () => reject(tx.error || Error("本地存储写入中断"));
  });
}

export const put = (store, value) => transaction(store, "readwrite", bucket => bucket.put(value));
export const getAll = (store, index, key) => transaction(store, "readonly", bucket => index ? bucket.index(index).getAll(key) : bucket.getAll());
export const append = (sessionId, value) => transaction("events", "readwrite", store => store.add({ ...value, sessionId }));
