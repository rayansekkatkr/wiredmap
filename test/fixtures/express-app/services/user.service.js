const User = require("../models/user");

const list = () => User.find();
const create = (body) => User.create(body);
const label = (user) => user.name;

module.exports = { list, create, label };
