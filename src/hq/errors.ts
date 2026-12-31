import { ErrorRequestHandler } from 'express';
export const hqError: ErrorRequestHandler = (err,_req,res,next) => {
  if (['DocumentNotFoundError','VersionError'].includes(err.name)) return void res.status(409).json({ message: 'Record changed. Refresh before editing.' });
  if (err.code === 11000) return void res.status(409).json({ message: 'This record already exists. Refresh and try again.' });
  if (['ValidationError','CastError','BSONError','StrictModeError'].includes(err.name)) {
    return void res.status(400).json({ message: 'Invalid record. Check the field values and references.' });
  }
  next(err);
};
