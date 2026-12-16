const db = require("../db");

class Report {
  constructor(title) {
    this.title = title;
  }

  count() {
    return this.title.length;
  }

  rows() {
    return db.query("select 1");
  }
}

module.exports = { Report, run: (report) => report.rows() };
