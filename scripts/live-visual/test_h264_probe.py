import unittest
from dataclasses import replace

from h264_probe import AVC, COUNT, STEP, Frame, run, transform, validate


class ProbeTest(unittest.TestCase):
    def setUp(self):
        self.frames = [Frame(i * STEP, STEP, b"\0\0\1\x67\0\0\1\x68\0\0\1\x65")
                       for i in range(COUNT)]

    def test_local_codec(self):
        self.assertEqual(run()["frames"], COUNT)

    def test_timestamp_gap(self):
        self.frames[1] = replace(self.frames[1], pts=0)
        with self.assertRaisesRegex(ValueError, "timestamp"):
            validate(self.frames)

    def test_no_headers(self):
        self.frames[0] = replace(self.frames[0], data=b"\0\0\1\x65")
        with self.assertRaisesRegex(ValueError, "SPS"):
            validate(self.frames)

    def test_long_prediction_chain(self):
        for i in range(1, COUNT):
            self.frames[i] = replace(self.frames[i], data=b"\0\0\1\x41", delta=True)
        with self.assertRaisesRegex(ValueError, "overdue"):
            validate(self.frames)

    def test_no_compressed_drop(self):
        with self.assertRaisesRegex(ValueError, "raw input"):
            transform(AVC, "identity", self.frames, latest=True)


if __name__ == "__main__":
    unittest.main()
