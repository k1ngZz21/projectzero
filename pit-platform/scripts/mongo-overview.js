// Prints each booking_db collection with its document count, then leaves mongosh open.
// Used by open-all.bat. Read-only: it changes nothing.
db = db.getSiblingDB("booking_db");
print("MongoDB booking_db (replica set " + rs.status().set + ")");
print("--------------------------------------------");
db.getCollectionNames().sort().forEach(function (c) {
  print(c.padEnd(16) + db.getCollection(c).countDocuments() + " documents");
});
print("");
print("Examples:");
print("  db.reservations.find().sort({_id: -1}).limit(3)");
print("  db.availability.find({booked: {$gt: 0}}).limit(5)");
print("  db.booking_logs.find().sort({_id: -1}).limit(5)");
