"""OCCT checker for the isolated fab-r4 enclosure fixture and signed KiCad STEP."""
import json
import math
import sys
from pathlib import Path

from OCP.Bnd import Bnd_Box
from OCP.BRep import BRep_Builder
from OCP.BRepAlgoAPI import BRepAlgoAPI_Common, BRepAlgoAPI_Cut
from OCP.BRepBndLib import BRepBndLib
from OCP.BRepCheck import BRepCheck_Analyzer
from OCP.BRepGProp import BRepGProp
from OCP.BRepPrimAPI import BRepPrimAPI_MakeBox, BRepPrimAPI_MakeCylinder
from OCP.GProp import GProp_GProps
from OCP.IFSelect import IFSelect_RetDone
from OCP.Interface import Interface_Static
from OCP.STEPCAFControl import STEPCAFControl_Reader
from OCP.STEPControl import STEPControl_AsIs, STEPControl_Writer
from OCP.TCollection import TCollection_ExtendedString
from OCP.TDataStd import TDataStd_Name
from OCP.TDF import TDF_LabelSequence
from OCP.TDocStd import TDocStd_Document
from OCP.TopAbs import TopAbs_SOLID
from OCP.TopExp import TopExp_Explorer
from OCP.TopoDS import TopoDS_Compound
from OCP.XCAFDoc import XCAFDoc_DocumentTool, XCAFDoc_ShapeTool
from OCP.gp import gp_Ax2, gp_Dir, gp_Pnt


VOLUME_TOLERANCE_MM3 = 0.00001


def rounded(value):
    if not math.isfinite(value):
        raise ValueError("Non-finite CAD measurement")
    return round(value, 6) + 0.0


def block(x1, y1, z1, x2, y2, z2):
    if x2 <= x1 or y2 <= y1 or z2 <= z1:
        raise ValueError("Invalid fixture box")
    return BRepPrimAPI_MakeBox(gp_Pnt(x1, y1, z1), gp_Pnt(x2, y2, z2)).Shape()


def cylinder(x, y, z, radius, height):
    axis = gp_Ax2(gp_Pnt(x, y, z), gp_Dir(0, 0, 1))
    return BRepPrimAPI_MakeCylinder(axis, radius, height).Shape()


def operation(constructor, target, tool):
    operation = constructor(target, tool)
    if not operation.IsDone() or operation.Shape().IsNull():
        raise ValueError("Open CASCADE Boolean operation failed")
    return operation.Shape()


def compound(shapes):
    if not shapes:
        raise ValueError("Empty CAD assembly")
    result = TopoDS_Compound()
    builder = BRep_Builder()
    builder.MakeCompound(result)
    for shape in shapes:
        builder.Add(result, shape)
    return result


def volume(shape):
    properties = GProp_GProps()
    BRepGProp.VolumeProperties_s(shape, properties, True)
    result = properties.Mass()
    if not math.isfinite(result):
        raise ValueError("Non-finite CAD volume")
    return abs(result)


def bounds(shape):
    result = Bnd_Box()
    BRepBndLib.AddOptimal_s(shape, result, False, False)
    if result.IsVoid():
        raise ValueError("CAD shape has empty bounds")
    return [rounded(value) for value in result.Get()]


def index_solids(shape):
    explorer = TopExp_Explorer(shape, TopAbs_SOLID)
    solids = []
    while explorer.More():
        solid = explorer.Current()
        solids.append((solid, bounds(solid)))
        explorer.Next()
    if not solids:
        raise ValueError("STEP shape contains no measurable B-Rep solids")
    return solids


def interference(solids, blocker):
    box = bounds(blocker)
    # Each positive interference comes from an exact solid Boolean. Bounds
    # discard distant solids and coplanar contacts before the native operation.
    return rounded(sum(volume(operation(BRepAlgoAPI_Common, solid, blocker))
                       for solid, extent in solids
                       if all(min(box[axis + 3], extent[axis + 3]) -
                              max(box[axis], extent[axis]) > 0.000001 for axis in range(3))))


def write_step(shape, filename):
    writer = STEPControl_Writer()
    if writer.Transfer(shape, STEPControl_AsIs) != IFSelect_RetDone:
        raise ValueError("Cannot transfer solid to STEP")
    if writer.Write(str(filename)) != IFSelect_RetDone:
        raise ValueError("Cannot write STEP solid")
    # OCCT's header uses wall-clock time. Quantitative geometry is unchanged.
    original = filename.read_text(encoding="utf-8")
    import re
    header = re.sub(r"(FILE_NAME\('[^']*',\s*')[^']*(')", r"\g<1>2026-01-01T00:00:00\2", original, count=1)
    filename.write_text(header, encoding="utf-8")


def read_assembly(filename, expected):
    reader = STEPCAFControl_Reader()
    reader.SetNameMode(True)
    Interface_Static.SetCVal_s("xstep.cascade.unit", "MM")
    if reader.ReadFile(str(filename)) != IFSelect_RetDone:
        raise ValueError("Cannot read signed KiCad assembly")
    document = TDocStd_Document(TCollection_ExtendedString("MDTV-XCAF"))
    if not reader.Transfer(document):
        raise ValueError("Cannot transfer signed KiCad assembly")
    tool = XCAFDoc_DocumentTool.ShapeTool_s(document.Main())
    roots = TDF_LabelSequence()
    tool.GetFreeShapes(roots)
    if roots.Length() != 1:
        raise ValueError("Expected one top-level signed KiCad assembly")
    root = roots.Value(1)
    assembly = XCAFDoc_ShapeTool.GetShape_s(root)
    if assembly.IsNull() or volume(assembly) <= VOLUME_TOLERANCE_MM3:
        raise ValueError("KiCad exported no STEP solids")

    labels = TDF_LabelSequence()
    if not XCAFDoc_ShapeTool.GetComponents_s(root, labels):
        raise ValueError("Signed KiCad STEP has no labelled assembly components")
    parts = {}
    model_origins = {}
    for i in range(1, labels.Length() + 1):
        label = labels.Value(i)
        name = TDataStd_Name()
        if label.IsAttribute(TDataStd_Name.GetID_s()) and label.FindAttribute(TDataStd_Name.GetID_s(), name):
            reference = str(name.Get().ToExtString())
            if reference in expected:
                shape = XCAFDoc_ShapeTool.GetShape_s(label)
                if shape.IsNull() or volume(shape) <= VOLUME_TOLERANCE_MM3:
                    raise ValueError("Component does not contain a solid: " + reference)
                parts.setdefault(reference, []).append(shape)
                placement = XCAFDoc_ShapeTool.GetLocation_s(label)
                model_origins.setdefault(reference, []).append(rounded(placement.Transformation().TranslationPart().Z()))
    return assembly, {reference: compound(shapes) for reference, shapes in parts.items()}, model_origins


def make_fixture(fixture):
    x1, y1, x2, y2 = fixture["cavityXYMm"]
    wall = fixture["wallThicknessMm"]
    floor = fixture["floorZMm"]
    lid = fixture["lidZMm"]
    usb = fixture["usbCutout"]
    half_opening = usb["widthMm"] / 2
    cutout = block(
        x1 - wall - 1, usb["centerYStepMm"] - half_opening, usb["minimumZMm"],
        x1 + 1, usb["centerYStepMm"] + half_opening, usb["maximumZMm"],
    )
    west = block(x1 - wall, y1, floor, x1, y2, lid)
    collision_solids = [
        operation(BRepAlgoAPI_Cut, west, cutout),
        block(x2, y1, floor, x2 + wall, y2, lid),
        block(x1 - wall, y1 - wall, floor, x2 + wall, y1, lid),
        block(x1 - wall, y2, floor, x2 + wall, y2 + wall, lid),
        block(x1, y1, floor, x2, y2, floor + 1),
    ]
    for standoff in fixture["standoffs"]:
        x, y = standoff["stepXYMm"]
        outer = cylinder(x, y, floor + 1, fixture["standoffOuterDiameterMm"] / 2, -floor - 1)
        bore = cylinder(x, y, floor, fixture["standoffDrillDiameterMm"] / 2, -floor + 1)
        collision_solids.append(operation(BRepAlgoAPI_Cut, outer, bore))
    lid_shape = block(x1 - wall, y1 - wall, lid, x2 + wall, y2 + wall, lid + wall)
    assembled = compound([*collision_solids, lid_shape])
    if not BRepCheck_Analyzer(assembled).IsValid():
        raise ValueError("Mechanical fixture is not a valid CAD solid assembly")
    return collision_solids, assembled, cutout, west, lid_shape


def inspect(filename, input_path, output_path, fixture_path):
    payload = json.loads(input_path.read_text(encoding="utf-8"))
    fixture = payload["fixture"]
    references = sorted(payload["modelReferences"])
    assembly, parts, origins = read_assembly(filename, references)
    obstructions, fixture_solid, cutout, west, lid = make_fixture(fixture)
    fixture_path.parent.mkdir(exist_ok=True, parents=True)
    write_step(fixture_solid, fixture_path)
    solids = index_solids(assembly)
    collisions = [interference(solids, obstruction) for obstruction in obstructions]
    usb_ref = fixture["usbCutout"]["reference"]
    usb = parts.get(usb_ref)
    usb_values = None
    if usb is not None:
        usb_setup = fixture["usbCutout"]
        usb_bounds = bounds(usb)
        center_y = (usb_bounds[1] + usb_bounds[4]) / 2
        x1 = fixture["cavityXYMm"][0]
        gauge_x1 = x1 - fixture["wallThicknessMm"] - 0.5
        gauge_x2 = max(x1 + 0.1, usb_bounds[0] + 0.1)
        half_width = usb_setup["matingGaugeWidthMm"] / 2
        half_height = usb_setup["matingGaugeHeightMm"] / 2
        gauge_z = usb_setup["matingAxisZMm"]
        gauge = block(gauge_x1, center_y - half_width, gauge_z - half_height,
                      gauge_x2, center_y + half_width, gauge_z + half_height)
        connector_solids = index_solids(usb)
        gauge_solids = index_solids(gauge)
        usb_values = {
            "boundsMm": usb_bounds,
            "openingIntersectionMm3": interference(connector_solids, cutout),
            "wallIntersectionMm3": interference(connector_solids, obstructions[0]),
            "wallPlaneIntersectionMm3": interference(connector_solids, west),
            "gaugeWallIntersectionMm3": interference(gauge_solids, obstructions[0]),
            "gaugeOpeningIntersectionMm3": interference(gauge_solids, cutout),
            "stepPortCenterYMm": rounded(center_y),
            "recessMm": rounded(max(0, usb_bounds[0] - x1)),
        }
    bores = {}
    for hole in fixture["standoffs"]:
        x, y = hole["stepXYMm"]
        probe = cylinder(x, y, 0.01, fixture["standoffDrillDiameterMm"] / 2 - 0.005,
                         payload["boardThicknessMm"] - 0.02)
        bores[hole["reference"]] = interference(solids, probe)
    output = {
        "kernel": "Open CASCADE 7.9.3",
        "assemblyBoundsMm": bounds(assembly),
        "assemblyVolumeMm3": rounded(volume(assembly)),
        "measuredReferences": sorted(parts.keys()),
        "absentReferences": sorted(set(references) - set(parts)),
        "components": [{"reference": key, "boundsMm": bounds(part), "volumeMm3": rounded(volume(part)),
                        "modelOriginsZMm": sorted(set(origins[key]))}
                       for key, part in sorted(parts.items())],
        "enclosureIntersectionsMm3": collisions,
        "lidIntersectionMm3": interference(solids, lid),
        "standoffBoreIntersectionsMm3": bores,
        "usb": usb_values,
        "volumeToleranceMm3": VOLUME_TOLERANCE_MM3,
    }
    output_path.write_text(json.dumps(output, sort_keys=True, indent=2) + "\n", encoding="utf-8")


def main(argv):
    if len(argv) == 6 and argv[1] == "inspect":
        inspect(*(Path(item) for item in argv[2:]))
    elif len(argv) == 4 and argv[1] == "test-capacitor":
        height = float(argv[3])
        if height not in (9.0, 15.0):
            raise ValueError("Unknown intentional capacitor geometry")
        # A controlled revision of the nominal radial can used for the height test.
        write_step(cylinder(0, 0, 0, 4, height), Path(argv[2]))
    else:
        raise ValueError("Expected inspect STEP INPUT OUTPUT FIXTURE or test-capacitor STEP HEIGHT")


if __name__ == "__main__":
    main(sys.argv)
